import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import {
	configuredBaseUrl,
	createProject,
	deleteProject,
	requireApiKey,
	uniqueProjectName,
} from "@neon/e2e-harness";
import {
	createNeonClient,
	NeonClientError,
	NeonNotFoundError,
	NeonWaitTimeoutError,
} from "@neon/sdk";
import { NeonDbError } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNeonTools, customToolIds, publishedId } from "../src/index.js";
import { registerNeonTools } from "../src/mcp.js";
import { holdingOutputContract } from "./output-contract.js";

const sqlToolIds = [
	"branches.create",
	"postgres.connectionString",
	"sql.run",
	"sql.runTransaction",
	"sql.explain",
	"schema.listTables",
	"schema.describeTable",
	"branches.describe",
	"queries.listSlow",
	"database.inspect",
	"migrations.prepare",
	"migrations.complete",
	"queryTuning.prepare",
	"queryTuning.complete",
] as const;

const READ_ONLY_ROLE = "e2e_reader";

const DATABASE_ROW = /^:file_folder: (.+) \(DATABASE\)$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The plan document from the single row `EXPLAIN (FORMAT JSON)` returns. */
const planDocument = (rows: readonly unknown[]): Record<string, unknown> => {
	const row = rows[0];
	const documents = isRecord(row) ? row["QUERY PLAN"] : undefined;
	const document = Array.isArray(documents) ? documents[0] : undefined;
	if (!isRecord(document)) throw new Error("No EXPLAIN plan document");
	return document;
};

/**
 * The SQL tools against one project. Tests run in order and build on each
 * other: the first creates `items`, later ones migrate and index it.
 */
describe.sequential("e2e — @neon/tools SQL tools", () => {
	const neon = createNeonClient({
		apiKey: requireApiKey(),
		baseUrl: configuredBaseUrl(),
		throwOnError: true,
	});
	const tools = holdingOutputContract(
		createNeonTools({
			apiKey: requireApiKey(),
			baseUrl: configuredBaseUrl(),
			tools: sqlToolIds,
		}),
	);
	let projectId: string;
	let mainBranchId: string;

	const run = (sql: string, extra: { max_rows?: number } = {}) =>
		tools["sql.run"].execute({ project_id: projectId, sql, ...extra });

	const branchExists = async (branchId: string) => {
		try {
			await neon.branches.get({ projectId, branchId });
			return true;
		} catch (error) {
			if (error instanceof NeonNotFoundError) return false;
			throw error;
		}
	};

	const branchIds = async () =>
		(await neon.branches.list({ projectId }).all()).map(
			(branch) => branch.id,
		);

	/** Polls until the project has no branch outside `expected`; a delete takes a moment to show. */
	const expectOnlyBranches = async (expected: readonly string[]) => {
		const deadline = Date.now() + 60_000;
		let extra: string[] = [];
		while (Date.now() < deadline) {
			extra = (await branchIds()).filter((id) => !expected.includes(id));
			if (extra.length === 0) return;
			await new Promise((resolve) => setTimeout(resolve, 2_000));
		}
		throw new Error(`Temporary branches left behind: ${extra.join(", ")}`);
	};

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("tools-sql"),
		});
		mainBranchId = (await neon.branches.getDefault({ projectId })).id;
		await neon.postgres.roles.create({
			projectId,
			branchId: mainBranchId,
			name: READ_ONLY_ROLE,
			access: "read_only",
			databaseName: "neondb",
			schemas: ["public"],
		});
	});

	afterAll(async () => {
		if (projectId) await deleteProject(projectId);
	});

	it("sql.run creates a table, inserts, and selects", async () => {
		await run(
			"CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL)",
		);
		const inserted = await run(
			"INSERT INTO items (name) VALUES ('a'), ('b'), ('c') RETURNING id",
		);
		expect(inserted.data.totalRowCount).toBe(3);
		const { data } = await run("SELECT name FROM items ORDER BY id");
		expect(data).toEqual({
			rows: [{ name: "a" }, { name: "b" }, { name: "c" }],
			totalRowCount: 3,
			truncated: false,
		});
	});

	it("sql.run caps rows at max_rows and says so", async () => {
		const { data } = await run("SELECT n FROM generate_series(1, 5) AS n", {
			max_rows: 2,
		});
		expect(data).toEqual({
			rows: [{ n: 1 }, { n: 2 }],
			totalRowCount: 5,
			truncated: true,
			note: "Showing the first 2 of 5 rows. To see more, raise `max_rows` or narrow the query with WHERE or LIMIT. The SQL already ran, so if it changed data, running it again repeats the change.",
		});
	});

	it("sql.run returns a bytea column the way JSON.stringify serializes a Buffer", async () => {
		const { data } = await run("SELECT '\\xdeadbeef'::bytea AS payload");
		expect(data.rows).toEqual([
			{ payload: { type: "Buffer", data: [222, 173, 190, 239] } },
		]);
	});

	it("SQL tools return dates and timestamps as Postgres text, and timestamptz as ISO when a JavaScript Date can hold it", async () => {
		const sql = `SELECT '2026-11-25'::date AS day,
			'2026-11-25 10:00:00.123456'::timestamp AS local_time,
			ARRAY['2026-11-25'::date, NULL] AS days,
			'294276-12-31 23:59:59'::timestamp AS last_timestamp,
			'5874897-12-31'::date AS last_date,
			'infinity'::timestamptz AS forever,
			ARRAY['294276-12-31 23:59:59+00'::timestamptz, NULL] AS stamps,
			'2026-11-25 10:00:00+00'::timestamptz AS today`;
		const expected = [
			{
				day: "2026-11-25",
				local_time: "2026-11-25 10:00:00.123456",
				days: ["2026-11-25", null],
				last_timestamp: "294276-12-31 23:59:59",
				last_date: "5874897-12-31",
				forever: "infinity",
				stamps: ["294276-12-31 23:59:59+00", null],
				today: "2026-11-25T10:00:00.000Z",
			},
		];
		expect((await run(sql)).data.rows).toEqual(expected);
		const readOnly = await tools["sql.run"].execute(
			{ project_id: projectId, sql },
			{ readOnly: true },
		);
		expect(readOnly.data.rows).toEqual(expected);
		const transaction = await tools["sql.runTransaction"].execute({
			project_id: projectId,
			sql_statements: [sql],
		});
		expect(transaction.data[0].rows).toEqual(expected);
	});

	it("sql.run rejects a syntax error with the Postgres NeonDbError", async () => {
		const failure = run("SELEC 1");
		await expect(failure).rejects.toBeInstanceOf(NeonDbError);
		await expect(failure).rejects.toMatchObject({ code: "42601" });
	});

	it("readOnly: sql.run reads but Postgres rejects writes", async () => {
		const context = { readOnly: true };
		const { data } = await tools["sql.run"].execute(
			{
				project_id: projectId,
				sql: "SELECT count(*)::int AS n FROM items",
			},
			context,
		);
		expect(data.rows).toEqual([{ n: 3 }]);
		const write = tools["sql.run"].execute(
			{
				project_id: projectId,
				sql: "INSERT INTO items (name) VALUES ('x')",
			},
			context,
		);
		await expect(write).rejects.toBeInstanceOf(NeonDbError);
		await expect(write).rejects.toMatchObject({ code: "25006" });
	});

	it("readOnly: transaction and migration tools refuse to run", async () => {
		const context = { readOnly: true };
		const branchesBefore = await neon.branches.list({ projectId }).all();
		const transaction = tools["sql.runTransaction"].execute(
			{ project_id: projectId, sql_statements: ["SELECT 1"] },
			context,
		);
		await expect(transaction).rejects.toBeInstanceOf(NeonClientError);
		await expect(transaction).rejects.toThrow(
			"run_transaction_sql is unavailable in read-only mode",
		);
		const migration = tools["migrations.prepare"].execute(
			{ project_id: projectId, migration_sql: "SELECT 1" },
			context,
		);
		await expect(migration).rejects.toBeInstanceOf(NeonClientError);
		await expect(migration).rejects.toThrow(
			"prepare_migrations is unavailable in read-only mode",
		);
		const branchesAfter = await neon.branches.list({ projectId }).all();
		expect(branchesAfter).toHaveLength(branchesBefore.length);
	});

	it("factory readOnly: sql.run runs in a READ ONLY transaction", async () => {
		const readOnlyTools = createNeonTools({
			apiKey: requireApiKey(),
			baseUrl: configuredBaseUrl(),
			tools: ["sql.run"],
			readOnly: true,
		});
		const write = readOnlyTools["sql.run"].execute({
			project_id: projectId,
			sql: "INSERT INTO items (name) VALUES ('x')",
		});
		await expect(write).rejects.toBeInstanceOf(NeonDbError);
		await expect(write).rejects.toMatchObject({ code: "25006" });
	});

	it("postgresRole: connects as the pinned role and rejects another role_name", async () => {
		const context = { postgresRole: READ_ONLY_ROLE };
		const { data } = await tools["sql.run"].execute(
			{ project_id: projectId, sql: "SELECT current_user AS role" },
			context,
		);
		expect(data.rows).toEqual([{ role: READ_ONLY_ROLE }]);
		const mismatch = tools["sql.run"].execute(
			{
				project_id: projectId,
				sql: "SELECT 1",
				role_name: "neondb_owner",
			},
			context,
		);
		await expect(mismatch).rejects.toBeInstanceOf(NeonClientError);
		await expect(mismatch).rejects.toThrow(
			`This connection is pinned to Postgres role "${READ_ONLY_ROLE}"; role_name "neondb_owner" is not allowed.`,
		);
	});

	it("postgres.connectionString resolves the database and role like the SQL tools", async () => {
		await neon.postgres.databases.create(
			{
				projectId,
				branchId: mainBranchId,
				name: "analytics",
				owner_name: "neondb_owner",
			},
			{ waitForReadiness: true },
		);
		// A second database would change what later tests inspect, so it is dropped here.
		try {
			const connect = (
				input: {
					database_name?: string;
					role_name?: string;
					pooled?: boolean;
				},
				context = {},
			) =>
				tools["postgres.connectionString"].execute(
					{ project_id: projectId, ...input },
					context,
				);

			// Two databases and two roles: @neon/sdk alone would refuse to pick.
			const omitted = new URL((await connect({})).data);
			expect(omitted.pathname).toBe("/neondb");
			expect(omitted.username).toBe("neondb_owner");
			expect(omitted.hostname).toContain("-pooler");

			const analytics = new URL(
				(await connect({ database_name: "analytics", pooled: false }))
					.data,
			);
			expect(analytics.pathname).toBe("/analytics");
			expect(analytics.username).toBe("neondb_owner");
			expect(analytics.hostname).not.toContain("-pooler");

			const pinned = new URL(
				(await connect({}, { postgresRole: READ_ONLY_ROLE })).data,
			);
			expect(pinned.username).toBe(READ_ONLY_ROLE);
			expect(pinned.pathname).toBe("/neondb");

			const mismatch = connect(
				{ role_name: "neondb_owner" },
				{ postgresRole: READ_ONLY_ROLE },
			);
			await expect(mismatch).rejects.toBeInstanceOf(NeonClientError);
			await expect(mismatch).rejects.toThrow(
				`This connection is pinned to Postgres role "${READ_ONLY_ROLE}"; role_name "neondb_owner" is not allowed.`,
			);
		} finally {
			await neon.postgres.databases.delete(
				{
					projectId,
					branchId: mainBranchId,
					databaseName: "analytics",
				},
				{ waitForReadiness: true },
			);
		}
	});

	it("the SQL tools name the branch's databases for postgres, which pg_database lists and the Neon API does not", async () => {
		const { data } = await run(
			"SELECT datname FROM pg_database WHERE datname = 'postgres'",
		);
		expect(data.rows).toEqual([{ datname: "postgres" }]);

		const target = {
			project_id: projectId,
			branch_id: mainBranchId,
			database_name: "postgres",
		};
		for (const call of [
			() => tools["sql.run"].execute({ ...target, sql: "SELECT 1" }),
			() =>
				tools["database.inspect"].execute({
					...target,
					check: "locks",
				}),
			() => tools["queries.listSlow"].execute(target),
		]) {
			const failure = call();
			await expect(failure).rejects.toBeInstanceOf(NeonClientError);
			await expect(failure).rejects.toThrow(
				`Neon reserves the "postgres" database and does not list it on this branch. Pass one of the branch's databases as database_name: "neondb".`,
			);
		}

		const { data: withRole } = await tools["sql.run"].execute({
			...target,
			role_name: "neondb_owner",
			sql: "SELECT current_database() AS name",
		});
		expect(withRole.rows).toEqual([{ name: "postgres" }]);

		const typo = tools["sql.run"].execute({
			...target,
			database_name: "nedb",
			sql: "SELECT 1",
		});
		await expect(typo).rejects.toBeInstanceOf(NeonClientError);
		await expect(typo).rejects.toThrow(
			`The Neon API does not list database "nedb" on this branch. Pass one of the branch's databases as database_name: "neondb".`,
		);
	});

	it("sql.runTransaction returns rows per statement", async () => {
		const { data } = await tools["sql.runTransaction"].execute({
			project_id: projectId,
			sql_statements: [
				"INSERT INTO items (name) VALUES ('d')",
				"SELECT count(*)::int AS n FROM items",
			],
		});
		expect(data).toEqual([
			{ rows: [], totalRowCount: 0, truncated: false },
			{ rows: [{ n: 4 }], totalRowCount: 1, truncated: false },
		]);
	});

	it("sql.explain returns the JSON plan, with timings only under analyze", async () => {
		const sql = "SELECT * FROM items WHERE name = 'b'";
		const plain = await tools["sql.explain"].execute({
			project_id: projectId,
			sql,
		});
		const plainDocument = planDocument(plain.data);
		expect(plainDocument).toMatchObject({
			Plan: { "Relation Name": "items" },
		});
		expect(plainDocument).not.toHaveProperty("Execution Time");
		const analyzed = await tools["sql.explain"].execute({
			project_id: projectId,
			sql,
			analyze: true,
		});
		expect(planDocument(analyzed.data)).toHaveProperty("Execution Time");
	});

	it("schema.listTables lists public.items", async () => {
		const { data } = await tools["schema.listTables"].execute({
			project_id: projectId,
		});
		expect(data).toContainEqual({
			table_schema: "public",
			table_name: "items",
			table_type: "BASE TABLE",
		});
	});

	it("schema.describeTable returns columns and a formatted description", async () => {
		const { data } = await tools["schema.describeTable"].execute({
			project_id: projectId,
			table_name: "public.items",
		});
		expect(data.raw.columns.map((column) => column.name)).toEqual([
			"id",
			"name",
		]);
		expect(data.raw.constraints).toContainEqual(
			expect.objectContaining({ type: "PRIMARY KEY" }),
		);
		expect(data.formatted).toContain("name text NOT NULL");
		const missing = tools["schema.describeTable"].execute({
			project_id: projectId,
			table_name: "does_not_exist",
		});
		await expect(missing).rejects.toBeInstanceOf(NeonClientError);
		await expect(missing).rejects.toThrow(
			"Table not found: does_not_exist",
		);
	});

	it("schema.describeTable lists every constraint, including EXCLUDE and no NOT NULL rows, for the owner and a SELECT-only role", async () => {
		await run("CREATE TABLE rooms (id int PRIMARY KEY)");
		await run(`CREATE TABLE bookings (
			id int PRIMARY KEY,
			room_id int NOT NULL REFERENCES rooms (id),
			code text UNIQUE,
			guests int CHECK (guests > 0),
			during tsrange,
			CONSTRAINT bookings_no_overlap EXCLUDE USING gist (during WITH &&)
		)`);
		try {
			for (const context of [{}, { postgresRole: READ_ONLY_ROLE }]) {
				const { data } = await tools["schema.describeTable"].execute(
					{ project_id: projectId, table_name: "bookings" },
					context,
				);
				expect(data.raw.constraints).toEqual([
					{
						name: "bookings_code_key",
						type: "UNIQUE",
						definition: "UNIQUE (code)",
					},
					{
						name: "bookings_guests_check",
						type: "CHECK",
						definition: "CHECK ((guests > 0))",
					},
					{
						name: "bookings_no_overlap",
						type: "EXCLUDE",
						definition: "EXCLUDE USING gist (during WITH &&)",
					},
					{
						name: "bookings_pkey",
						type: "PRIMARY KEY",
						definition: "PRIMARY KEY (id)",
					},
					{
						name: "bookings_room_id_fkey",
						type: "FOREIGN KEY",
						definition:
							"FOREIGN KEY (room_id) REFERENCES rooms(id)",
					},
				]);
				expect(data.formatted).toContain("room_id integer NOT NULL");
				expect(data.formatted).toContain(
					"bookings_no_overlap (EXCLUDE)\n    EXCLUDE USING gist (during WITH &&)",
				);
			}
		} finally {
			await run("DROP TABLE bookings, rooms");
		}
	});

	it("schema.describeTable resolves a qualified name longer than 63 bytes", async () => {
		const longName = `long_${"a".repeat(58)}`;
		await run(`CREATE TABLE ${longName} (id int)`);
		try {
			for (const tableName of [
				`public.${longName}`,
				`"public"."${longName}"`,
			]) {
				const { data } = await tools["schema.describeTable"].execute({
					project_id: projectId,
					table_name: tableName,
				});
				expect(data.raw.columns.map((column) => column.name)).toEqual([
					"id",
				]);
			}
		} finally {
			await run(`DROP TABLE ${longName}`);
		}
	});

	it("schema.describeTable lists the indexes of a partitioned table, each partition, and a materialized view", async () => {
		await run(
			"CREATE TABLE events (id int PRIMARY KEY, kind text) PARTITION BY RANGE (id)",
		);
		try {
			await run(
				"CREATE TABLE events_1 PARTITION OF events FOR VALUES FROM (0) TO (1000)",
			);
			await run("CREATE INDEX events_kind_idx ON events (kind)");
			await run("CREATE INDEX events_1_only_idx ON events_1 (kind, id)");
			const indexNames = async (tableName: string) => {
				const { data } = await tools["schema.describeTable"].execute({
					project_id: projectId,
					table_name: tableName,
				});
				return data.raw.indexes.map((index) => index.name).sort();
			};

			expect(await indexNames("events")).toEqual([
				"events_kind_idx",
				"events_pkey",
			]);
			expect(await indexNames("events_1")).toEqual([
				"events_1_kind_idx",
				"events_1_only_idx",
				"events_1_pkey",
			]);

			await run(
				"CREATE MATERIALIZED VIEW event_kinds AS SELECT DISTINCT kind FROM events",
			);
			await run(
				"CREATE INDEX event_kinds_kind_idx ON event_kinds (kind)",
			);
			expect(await indexNames("event_kinds")).toEqual([
				"event_kinds_kind_idx",
			]);
		} finally {
			await run("DROP MATERIALIZED VIEW IF EXISTS event_kinds");
			await run("DROP TABLE events");
		}
	});

	it("schema.describeTable resolves mixed-case names as schema.listTables returns them, and refuses a name two tables match", async () => {
		await run('CREATE TABLE "User" (id int PRIMARY KEY, email text)');
		await run('CREATE SCHEMA "Auth"');
		await run(
			'CREATE TABLE "Auth"."User" (id int PRIMARY KEY, token text)',
		);
		const describedColumns = async (tableName: string) => {
			const { data } = await tools["schema.describeTable"].execute({
				project_id: projectId,
				table_name: tableName,
			});
			return data.raw.columns.map((column) => column.name);
		};
		try {
			const { data: tables } = await tools["schema.listTables"].execute({
				project_id: projectId,
			});
			expect(tables).toContainEqual({
				table_schema: "Auth",
				table_name: "User",
				table_type: "BASE TABLE",
			});
			for (const tableName of ["User", "public.User", '"User"']) {
				expect(await describedColumns(tableName)).toEqual([
					"id",
					"email",
				]);
			}
			for (const tableName of ["Auth.User", '"Auth"."User"']) {
				expect(await describedColumns(tableName)).toEqual([
					"id",
					"token",
				]);
			}

			await run('CREATE TABLE "user" (id int, name text)');
			for (const tableName of ["User", "public.User"]) {
				const ambiguous = tools["schema.describeTable"].execute({
					project_id: projectId,
					table_name: tableName,
				});
				await expect(ambiguous).rejects.toBeInstanceOf(NeonClientError);
				await expect(ambiguous).rejects.toThrow(
					`Table name ${tableName} matches 2 tables. Pass one of these quoted names: public."User", public."user"`,
				);
			}
			expect(await describedColumns('public."User"')).toEqual([
				"id",
				"email",
			]);
			expect(await describedColumns("user")).toEqual(["id", "name"]);

			const { data: tuning } = await tools["queryTuning.prepare"].execute(
				{
					project_id: projectId,
					database_name: "neondb",
					sql: 'SELECT count(*) FROM "User"',
				},
			);
			try {
				expect(
					tuning.table_schemas.map((table) => ({
						tableName: table.tableName,
						columns: table.schema.columns.map(
							(column) => column.name,
						),
					})),
				).toEqual([
					{ tableName: "public.User", columns: ["id", "email"] },
				]);
			} finally {
				await tools["queryTuning.complete"].execute({
					...tuning.complete,
					suggested_sql_statements: [],
					apply_changes: false,
				});
			}
		} finally {
			await run('DROP TABLE IF EXISTS "User", "user", "Auth"."User"');
			await run('DROP SCHEMA "Auth"');
		}
	});

	it("branches.describe returns branch details and the database tree", async () => {
		const { data } = await tools["branches.describe"].execute({
			project_id: projectId,
			branch_id: mainBranchId,
		});
		expect(data.branch.id).toBe(mainBranchId);
		expect(data.text).toContain("Branch Details:");
		expect(data.database_structure?.[0]).toEqual([]);
		expect(data.database_structure?.[1]).toContainEqual({
			tree_structure: ":file_folder: neondb (DATABASE)",
		});
		expect(JSON.stringify(data.database_structure)).toContain(
			"items (TABLE)",
		);
		expect(data).not.toHaveProperty("database_structure_error");
	});

	it("branches.describe lists exactly the databases the SQL tools accept", async () => {
		await neon.postgres.databases.create(
			{
				projectId,
				branchId: mainBranchId,
				name: "reports",
				owner_name: "neondb_owner",
			},
			{ waitForReadiness: true },
		);
		// A second database would change what later tests inspect, so it is dropped here.
		try {
			const { data } = await tools["branches.describe"].execute({
				project_id: projectId,
				branch_id: mainBranchId,
			});
			const listed = (data.database_structure?.[1] ?? []).flatMap(
				(row) => {
					const tree = row.tree_structure;
					const name =
						typeof tree === "string"
							? DATABASE_ROW.exec(tree)?.[1]
							: undefined;
					return name === undefined ? [] : [name];
				},
			);
			const registered = await neon.postgres.databases.list({
				projectId,
				branchId: mainBranchId,
			});
			expect(listed.sort()).toEqual(
				registered.map((database) => database.name).sort(),
			);
			for (const databaseName of listed) {
				const { data: result } = await tools["sql.run"].execute({
					project_id: projectId,
					branch_id: mainBranchId,
					database_name: databaseName,
					sql: "SELECT current_database() AS name",
				});
				expect(result.rows).toEqual([{ name: databaseName }]);
			}
		} finally {
			await neon.postgres.databases.delete(
				{
					projectId,
					branchId: mainBranchId,
					databaseName: "reports",
				},
				{ waitForReadiness: true },
			);
		}
	});

	it("branches.describe only reads: it works read-only and as a role without CREATE, and leaves show_db_tree alone", async () => {
		await run(
			"CREATE FUNCTION public.show_db_tree() RETURNS text LANGUAGE sql AS $$ SELECT 'mine' $$",
		);
		for (const context of [
			{ readOnly: true },
			{ postgresRole: READ_ONLY_ROLE },
		]) {
			const { data } = await tools["branches.describe"].execute(
				{ project_id: projectId, branch_id: mainBranchId },
				context,
			);
			expect(data).not.toHaveProperty("database_structure_error");
			expect(JSON.stringify(data.database_structure)).toContain(
				"items (TABLE)",
			);
		}
		const { data } = await run("SELECT public.show_db_tree() AS value");
		expect(data.rows).toEqual([{ value: "mine" }]);
		await run("DROP FUNCTION public.show_db_tree()");
	});

	it("branches.describe reports why the tree is missing when it cannot connect", async () => {
		const { data } = await tools["branches.describe"].execute(
			{ project_id: projectId, branch_id: mainBranchId },
			{ postgresRole: "no_such_role" },
		);
		expect(data.branch.id).toBe(mainBranchId);
		expect(data.database_structure).toBeNull();
		expect(data.database_structure_error).toContain(
			'Database structure unavailable as Postgres role "no_such_role"',
		);
	});

	it("queries.listSlow and database.inspect give the same guidance for a missing extension", async () => {
		const { data: installed } = await run(
			"SELECT extname FROM pg_extension WHERE extname IN ('pg_stat_statements', 'neon')",
		);
		expect(installed.rows).toEqual([]);
		const expectMissing = async (
			call: Promise<unknown>,
			needs: string,
			extension: string,
		) => {
			await expect(call).rejects.toBeInstanceOf(NeonClientError);
			await expect(call).rejects.toThrow(
				`${needs} needs the "${extension}" extension, which is not installed on database "neondb". Installing it writes to the user's database, so ask the user first, then run \`CREATE EXTENSION IF NOT EXISTS ${extension};\`.`,
			);
		};
		await expectMissing(
			tools["queries.listSlow"].execute({ project_id: projectId }),
			"Listing slow queries",
			"pg_stat_statements",
		);
		await expectMissing(
			tools["database.inspect"].execute({
				project_id: projectId,
				database_name: "neondb",
				check: "outliers",
			}),
			'The "outliers" check',
			"pg_stat_statements",
		);
		await expectMissing(
			tools["database.inspect"].execute({
				project_id: projectId,
				database_name: "neondb",
				check: "lfc-hit-rate",
			}),
			'The "lfc-hit-rate" check',
			"neon",
		);
	});

	it("queries.listSlow and database.inspect read extensions installed in a schema off the search_path", async () => {
		await run('CREATE SCHEMA "Extensions"');
		try {
			await run(
				'CREATE EXTENSION pg_stat_statements SCHEMA "Extensions"',
			);
			await run('CREATE EXTENSION neon SCHEMA "Extensions"');
			await run("SELECT count(*) FROM items");
			const { data: slow } = await tools["queries.listSlow"].execute({
				project_id: projectId,
				limit: 5,
			});
			expect(slow.slow_queries.length).toBeGreaterThan(0);
			for (const check of [
				"outliers",
				"calls",
				"lfc-hit-rate",
				"working-set",
			] as const) {
				const { data } = await tools["database.inspect"].execute({
					project_id: projectId,
					database_name: "neondb",
					check,
				});
				expect(data.rows.length, check).toBeGreaterThan(0);
			}
		} finally {
			await run('DROP SCHEMA IF EXISTS "Extensions" CASCADE');
		}
	});

	it("queries.listSlow lists statements from pg_stat_statements", async () => {
		await run("CREATE EXTENSION pg_stat_statements");
		await run("SELECT count(*) FROM items");
		const { data } = await tools["queries.listSlow"].execute({
			project_id: projectId,
			limit: 5,
		});
		expect(data.total_queries_found).toBe(data.slow_queries.length);
		expect(data.slow_queries.length).toBeGreaterThan(0);
		expect(data.slow_queries.length).toBeLessThanOrEqual(5);
		expect(data.slow_queries[0]).toEqual(
			expect.objectContaining({
				query: expect.any(String),
				shared_blocks: expect.any(Object),
				wal: expect.any(Object),
			}),
		);
	});

	it("outliers, calls, and queries.listSlow leave out Neon's own statements and their own SQL", async () => {
		const sessionReset = [
			"CLOSE ALL",
			"SET SESSION AUTHORIZATION DEFAULT",
			"RESET ALL",
			"DEALLOCATE ALL",
			"UNLISTEN *",
			"SELECT pg_advisory_unlock_all()",
			"DISCARD TEMP",
			"DISCARD SEQUENCES",
		];
		// Result rows carry no role, and the user's role also runs some of the
		// same statements (`COMMIT`), so compare only what `cloud_admin` alone ran.
		const { data: platform } = await run(
			`SELECT s.query FROM pg_stat_statements s
			 JOIN pg_roles r ON r.oid = s.userid
			 WHERE r.rolname = 'cloud_admin'
			   AND NOT EXISTS (
			     SELECT 1 FROM pg_stat_statements o
			     WHERE o.queryid = s.queryid AND o.userid <> s.userid
			   )`,
			{ max_rows: 1000 },
		);
		const platformQueries = platform.rows.map((row) => String(row.query));
		const { data: counts } = await run(
			`SELECT
			   count(*) FILTER (
			     WHERE query IN (${sessionReset.map((query) => `'${query}'`).join(", ")})
			   )::int AS resets,
			   count(*) FILTER (WHERE query LIKE '%/* neon inspect */%')::int AS tagged
			 FROM pg_stat_statements`,
		);
		// Without each kind of statement in the stats, the checks below pass on
		// unfiltered output too. `tagged` counts the earlier listSlow run's SQL.
		expect(platformQueries.length).toBeGreaterThan(0);
		expect(counts.rows[0]?.resets).toBeGreaterThan(0);
		expect(counts.rows[0]?.tagged).toBeGreaterThan(0);

		const notWorkload = (query: string) =>
			platformQueries.includes(query) ||
			sessionReset.includes(query) ||
			query.includes("/* neon inspect */");
		for (const check of ["outliers", "calls"] as const) {
			const { data } = await tools["database.inspect"].execute({
				project_id: projectId,
				check,
			});
			const queries = data.rows.map((row) => String(row.query));
			expect(queries.length, check).toBeGreaterThan(0);
			expect(queries.filter(notWorkload), check).toEqual([]);
		}
		const { data } = await tools["queries.listSlow"].execute({
			project_id: projectId,
			limit: 1000,
		});
		const queries = data.slow_queries.map((row) => String(row.query));
		expect(queries.filter(notWorkload)).toEqual([]);
		expect(queries).toContain("SELECT count(*) FROM items");
	});

	it("queries.listSlow leaves out statements from other databases on the compute", async () => {
		const marker = "SELECT pg_sleep($1) AS reports_database_marker";
		await neon.postgres.databases.create(
			{
				projectId,
				branchId: mainBranchId,
				name: "reports",
				owner_name: "neondb_owner",
			},
			{ waitForReadiness: true },
		);
		// A second database would change what later tests inspect, so it is dropped here.
		try {
			await tools["sql.run"].execute({
				project_id: projectId,
				branch_id: mainBranchId,
				database_name: "reports",
				sql: "SELECT pg_sleep(0.5) AS reports_database_marker",
			});
			// pg_stat_statements is shared by every database on the compute, so
			// without this row the check below passes on unfiltered output too.
			const { data: everywhere } = await run(
				"SELECT query FROM pg_stat_statements WHERE query LIKE '%reports_database_marker%'",
			);
			expect(everywhere.rows).toContainEqual({ query: marker });

			const { data } = await tools["queries.listSlow"].execute({
				project_id: projectId,
				database_name: "neondb",
				limit: 1000,
			});
			const queries = data.slow_queries.map((row) => String(row.query));
			expect(queries).not.toContain(marker);
			expect(queries).toContain("SELECT count(*) FROM items");
		} finally {
			await neon.postgres.databases.delete(
				{
					projectId,
					branchId: mainBranchId,
					databaseName: "reports",
				},
				{ waitForReadiness: true },
			);
		}
	});

	it("database.inspect runs table-sizes across every database", async () => {
		const { data } = await tools["database.inspect"].execute({
			project_id: projectId,
			check: "table-sizes",
		});
		expect(data).toMatchObject({
			check: "table-sizes",
			projectId,
			branchId: mainBranchId,
			databases: ["neondb"],
			fields: ["database", "schema", "name", "size"],
			truncated: false,
		});
		expect(data.rows).toContainEqual(
			expect.objectContaining({
				database: "neondb",
				schema: "public",
				name: "items",
			}),
		);
	});

	it("database.inspect keeps the SDK error class when it adds the database to the message", async () => {
		const failure = tools["database.inspect"].execute(
			{ project_id: projectId, check: "table-sizes" },
			{ postgresRole: "no_such_role" },
		);
		await expect(failure).rejects.toBeInstanceOf(NeonNotFoundError);
		await expect(failure).rejects.toThrow("(database neondb)");
		await expect(failure).rejects.toMatchObject({ status: 404 });
	});

	it("database.inspect keeps the driver's NeonDbError when the role cannot log in", async () => {
		const role = "e2e_nologin";
		await run(`CREATE ROLE ${role} LOGIN PASSWORD '${randomUUID()}'`);
		try {
			// connection_uri knows only roles the API has picked up from Postgres.
			await expect
				.poll(
					async () =>
						(
							await neon.postgres.roles.list({
								projectId,
								branchId: mainBranchId,
							})
						).map((listed) => listed.name),
					{ timeout: 60_000, interval: 2_000 },
				)
				.toContain(role);
			await run(`ALTER ROLE ${role} NOLOGIN`);
			const failure = tools["database.inspect"].execute(
				{
					project_id: projectId,
					check: "table-sizes",
					database_name: "neondb",
				},
				{ postgresRole: role },
			);
			await expect(failure).rejects.toBeInstanceOf(NeonDbError);
			await expect(failure).rejects.toMatchObject({
				severity: "FATAL",
				code: expect.stringMatching(/^[0-9A-Z]{5}$/),
			});
		} finally {
			await run(`DROP ROLE ${role}`);
		}
	});

	it("migrations.prepare then complete with apply_changes applies to the parent and deletes the temporary branch", async () => {
		const prepared = await tools["migrations.prepare"].execute({
			project_id: projectId,
			migration_sql: "ALTER TABLE items ADD COLUMN note text;",
		});
		const { complete } = prepared.data;
		expect(complete).toEqual({
			migration_id: expect.any(String),
			migration_sql: "ALTER TABLE items ADD COLUMN note text;",
			database_name: "neondb",
			project_id: projectId,
			temporary_branch_id: expect.any(String),
			parent_branch_id: mainBranchId,
		});
		expect(prepared.data.temporary_branch).toEqual({
			id: complete.temporary_branch_id,
			name: expect.stringMatching(/^mcp-migration-/),
			parent_id: mainBranchId,
		});
		const temporaryBranch = await neon.branches.get({
			projectId,
			branchId: complete.temporary_branch_id,
		});
		expect(temporaryBranch.name).toBe(prepared.data.temporary_branch.name);
		expect(prepared.data.migration_result).toEqual([[]]);
		const before = await tools["schema.describeTable"].execute({
			project_id: projectId,
			table_name: "items",
		});
		expect(
			before.data.raw.columns.map((column) => column.name),
		).not.toContain("note");

		const { data: completed } = await tools["migrations.complete"].execute({
			...prepared.data.complete,
			apply_changes: true,
		});
		expect(completed).toMatchObject({
			applied: true,
			deletedBranchId: complete.temporary_branch_id,
		});
		expect(completed).not.toHaveProperty("cleanupError");
		const after = await tools["schema.describeTable"].execute({
			project_id: projectId,
			table_name: "items",
		});
		expect(after.data.raw.columns.map((column) => column.name)).toContain(
			"note",
		);
		expect(await branchExists(complete.temporary_branch_id)).toBe(false);
	});

	it("migrations.complete with apply_changes false discards and deletes the temporary branch", async () => {
		const { data: prepared } = await tools["migrations.prepare"].execute({
			project_id: projectId,
			migration_sql:
				"CREATE TABLE discarded (id int); SELECT 42 AS answer",
		});
		expect(prepared.migration_result).toEqual([[], [{ answer: 42 }]]);
		const { data: completed } = await tools["migrations.complete"].execute({
			...prepared.complete,
			apply_changes: false,
		});
		expect(completed).toEqual({
			applied: false,
			deletedBranchId: prepared.complete.temporary_branch_id,
		});
		const { data: tables } = await tools["schema.listTables"].execute({
			project_id: projectId,
		});
		expect(tables.map((table) => table.table_name)).not.toContain(
			"discarded",
		);
		expect(await branchExists(prepared.complete.temporary_branch_id)).toBe(
			false,
		);
	});

	it("queryTuning.prepare then complete applies the index to the parent and deletes the temporary branch", async () => {
		const { data: prepared } = await tools["queryTuning.prepare"].execute({
			project_id: projectId,
			database_name: "neondb",
			sql: "SELECT count(*) FROM items WHERE name = 'b'",
		});
		expect(prepared.table_schemas.map((table) => table.tableName)).toEqual([
			"public.items",
		]);
		const root = planDocument(prepared.execution_plan).Plan;
		if (!isRecord(root)) throw new Error("No root plan node");
		expect(root["Node Type"]).toBe("Aggregate");
		expect(prepared.baseline_metrics).toMatchObject({
			executionTime: expect.any(Number),
			actualRows: 1,
			totalCost: root["Total Cost"],
			bufferUsage: {
				shared: expect.objectContaining({
					hit: root["Shared Hit Blocks"],
				}),
			},
		});
		expect(prepared.baseline_metrics.executionTime).toBeGreaterThan(0);
		expect(prepared.complete).toEqual({
			tuning_id: expect.any(String),
			database_name: "neondb",
			project_id: projectId,
			temporary_branch_id: expect.any(String),
		});
		const temporaryBranchId = prepared.complete.temporary_branch_id;
		expect(await branchExists(temporaryBranchId)).toBe(true);

		const { data: completed } = await tools["queryTuning.complete"].execute(
			{
				...prepared.complete,
				suggested_sql_statements: [
					"CREATE INDEX items_name_idx ON items (name)",
				],
				apply_changes: true,
			},
		);
		expect(completed).toMatchObject({
			appliedChanges: ["CREATE INDEX items_name_idx ON items (name)"],
			deletedBranches: [temporaryBranchId],
		});
		const { data: described } = await tools["schema.describeTable"].execute(
			{
				project_id: projectId,
				table_name: "items",
			},
		);
		expect(described.raw.indexes.map((index) => index.name)).toContain(
			"items_name_idx",
		);
		expect(await branchExists(temporaryBranchId)).toBe(false);
	});

	const itemsIndexNames = async () => {
		const { data } = await tools["schema.describeTable"].execute({
			project_id: projectId,
			table_name: "items",
		});
		return data.raw.indexes.map((index) => index.name);
	};

	it("queryTuning.complete applies CREATE INDEX CONCURRENTLY, which Postgres refuses inside a transaction", async () => {
		const { data: prepared } = await tools["queryTuning.prepare"].execute({
			project_id: projectId,
			database_name: "neondb",
			sql: "SELECT name FROM items WHERE id = 2",
		});
		const temporaryBranchId = prepared.complete.temporary_branch_id;
		const statement =
			"CREATE INDEX CONCURRENTLY items_id_name_idx ON items (id, name)";

		const { data: completed } = await tools["queryTuning.complete"].execute(
			{
				...prepared.complete,
				suggested_sql_statements: [statement],
				apply_changes: true,
			},
		);
		expect(completed).toMatchObject({
			appliedChanges: [statement],
			results: [[]],
			deletedBranches: [temporaryBranchId],
		});
		expect(await itemsIndexNames()).toContain("items_id_name_idx");
		expect(await branchExists(temporaryBranchId)).toBe(false);
	});

	it("queryTuning.complete stops at the first failing statement and says which ones were applied", async () => {
		const { data: prepared } = await tools["queryTuning.prepare"].execute({
			project_id: projectId,
			database_name: "neondb",
			sql: "SELECT count(*) FROM items WHERE lower(name) = 'b'",
		});
		const temporaryBranchId = prepared.complete.temporary_branch_id;

		try {
			const failure = tools["queryTuning.complete"].execute({
				...prepared.complete,
				suggested_sql_statements: [
					"CREATE INDEX items_lower_name_idx ON items (lower(name))",
					"CREATE INDEX missing_table_idx ON missing_table (id)",
					"CREATE INDEX items_id_desc_idx ON items (id DESC)",
				],
				apply_changes: true,
			});
			await expect(failure).rejects.toBeInstanceOf(NeonDbError);
			await expect(failure).rejects.toMatchObject({
				code: "42P01",
				message:
					'Applied 1 of 3 statements; statement 2 failed: relation "missing_table" does not exist',
			});
			const indexes = await itemsIndexNames();
			expect(indexes).toContain("items_lower_name_idx");
			expect(indexes).not.toContain("items_id_desc_idx");
		} finally {
			await tools["queryTuning.complete"].execute({
				...prepared.complete,
				suggested_sql_statements: [],
				apply_changes: false,
			});
		}
		expect(await branchExists(temporaryBranchId)).toBe(false);
	});

	it("a readiness timeout in the prepare tools deletes the temporary branch", async () => {
		const impatient = holdingOutputContract(
			createNeonTools({
				apiKey: requireApiKey(),
				baseUrl: configuredBaseUrl(),
				wait: { timeoutMs: 1 },
				tools: ["migrations.prepare", "queryTuning.prepare"],
			}),
		);
		const before = await branchIds();
		await expect(
			impatient["migrations.prepare"].execute({
				project_id: projectId,
				migration_sql: "CREATE TABLE never_created (id int);",
			}),
		).rejects.toBeInstanceOf(NeonWaitTimeoutError);
		await expect(
			impatient["queryTuning.prepare"].execute({
				project_id: projectId,
				database_name: "neondb",
				sql: "SELECT count(*) FROM items",
			}),
		).rejects.toBeInstanceOf(NeonWaitTimeoutError);
		await expectOnlyBranches(before);
		const branches = await neon.branches.list({ projectId }).all();
		expect(
			branches.filter((branch) =>
				branch.name.startsWith("mcp-migration-"),
			),
		).toEqual([]);
	});

	it("every new tool is listed over MCP and sql.run is callable", async () => {
		const allTools = holdingOutputContract(
			createNeonTools({
				apiKey: requireApiKey(),
				baseUrl: configuredBaseUrl(),
				tools: customToolIds,
			}),
		);
		const server = new McpServer({ name: "e2e", version: "1.0.0" });
		registerNeonTools(server, allTools);
		const client = new Client({ name: "e2e-client", version: "1.0.0" });
		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await Promise.all([
			server.connect(serverTransport),
			client.connect(clientTransport),
		]);
		try {
			const listed = await client.listTools();
			expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
				customToolIds.map(publishedId).sort(),
			);
			const called = await client.callTool({
				name: publishedId("sql.run"),
				arguments: {
					project_id: projectId,
					sql: "SELECT count(*)::int AS n FROM items",
				},
			});
			expect(called.isError).not.toBe(true);
			expect(called.structuredContent).toEqual({
				data: { rows: [{ n: 4 }], totalRowCount: 1, truncated: false },
			});
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("branches.delete returns the deleted branch, then null for the same id", async () => {
		const branchTools = holdingOutputContract(
			createNeonTools({
				apiKey: requireApiKey(),
				baseUrl: configuredBaseUrl(),
				tools: ["branches.delete"],
			}),
		);
		const branch = await neon.branches.create({
			projectId,
			name: "e2e-delete-branch",
			noCompute: true,
		});
		const remove = () =>
			branchTools["branches.delete"].execute({
				project_id: projectId,
				branch_id: branch.id,
			});

		expect((await remove()).data).toMatchObject({
			id: branch.id,
			name: "e2e-delete-branch",
		});
		expect((await remove()).data).toBeNull();
	});

	it("branches.create recovers a deleted row by LSN or timestamp", async () => {
		await run("CREATE TABLE recovery AS SELECT 1 AS id");
		const { data } = await run(
			"SELECT pg_current_wal_flush_lsn()::text AS lsn, clock_timestamp() AS ts",
		);
		const { lsn, ts } = data.rows[0];
		if (typeof lsn !== "string" || typeof ts !== "string") {
			throw new Error("Expected an LSN and timestamp from the parent");
		}
		await run("DELETE FROM recovery");
		for (const point of [{ parent_lsn: lsn }, { parent_timestamp: ts }]) {
			const { data: branch } = await tools["branches.create"].execute({
				project_id: projectId,
				...point,
			});
			const recovered = await tools["sql.run"].execute({
				project_id: projectId,
				branch_id: branch.id,
				sql: "SELECT id FROM recovery",
			});
			expect(recovered.data.rows).toEqual([{ id: 1 }]);
		}
		expect((await run("SELECT id FROM recovery")).data.rows).toEqual([]);
	});

	it("branches.create with schema_only copies tables without rows, at the latest schema or an LSN", async () => {
		await run("CREATE TABLE schema_only_before AS SELECT 1 AS id");
		const { data } = await run(
			"SELECT pg_current_wal_flush_lsn()::text AS lsn",
		);
		const { lsn } = data.rows[0];
		if (typeof lsn !== "string") {
			throw new Error("Expected an LSN from the parent");
		}
		await run("CREATE TABLE schema_only_after AS SELECT 1 AS id");
		for (const { point, laterTable } of [
			{ point: {}, laterTable: "schema_only_after" },
			{ point: { parent_lsn: lsn }, laterTable: null },
		]) {
			const { data: branch } = await tools["branches.create"].execute({
				project_id: projectId,
				schema_only: true,
				...point,
			});
			expect(branch.parent_id).toBeUndefined();
			const copied = await tools["sql.run"].execute({
				project_id: projectId,
				branch_id: branch.id,
				sql: "SELECT (SELECT count(*)::int FROM schema_only_before) AS rows, to_regclass('schema_only_after')::text AS later_table",
			});
			expect(copied.data.rows).toEqual([
				{ rows: 0, later_table: laterTable },
			]);
		}
		expect(
			(await run("SELECT id FROM schema_only_before")).data.rows,
		).toEqual([{ id: 1 }]);
	});
});

describe("e2e — @neon/tools docs and feedback tools", () => {
	const tools = holdingOutputContract(
		createNeonTools({
			tools: ["docs.search", "docs.get", "feedback.send"],
		}),
	);

	it("docs.search queries neon.com without an API key", async () => {
		const { data } = await tools["docs.search"].execute({
			query: "branching",
			limit: 3,
		});
		expect(data.hits.length).toBeGreaterThan(0);
		expect(data.hits.length).toBeLessThanOrEqual(3);
		expect(data.hits[0]).toEqual({
			title: expect.any(String),
			url: expect.any(String),
			slug: expect.any(String),
			category: expect.any(String),
			breadcrumb: expect.any(Array),
			heading: expect.any(String),
			excerpt: expect.any(String),
		});
	});

	it("docs.get reads a page as markdown without an API key", async () => {
		const { data } = await tools["docs.get"].execute({
			slug: "docs/introduction/branching",
		});
		expect(data.url).toBe(
			"https://neon.com/docs/introduction/branching.md",
		);
		expect(data.markdown).toContain("Branching");
		const missing = tools["docs.get"].execute({
			slug: "docs/does-not-exist-e2e",
		});
		await expect(missing).rejects.toBeInstanceOf(NeonClientError);
		await expect(missing).rejects.toThrow(
			'Doc page not found: "docs/does-not-exist-e2e.md"',
		);
		await expect(
			tools["docs.get"].execute({ slug: "../etc/passwd" }),
		).rejects.toThrow('path traversal ("..") is not allowed');
	});

	it("docs.get drops neon.com's agent skills note and feedback footer", async () => {
		const { data } = await tools["docs.get"].execute({
			slug: "docs/connect/connection-pooling",
		});
		expect(data.markdown).toContain(
			"> Full Neon documentation index: https://neon.com/docs/llms.txt\n",
		);
		expect(data.markdown).toContain("# Connection pooling");
		expect(data.markdown).not.toContain("Agent skills:");
		expect(data.markdown).not.toContain("Note for AI assistants");
	});

	it("feedback.send posts { feedback, source } and needs no API key", async () => {
		const received: { body: unknown; contentType?: string }[] = [];
		const readBody = async (request: IncomingMessage) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			return JSON.parse(Buffer.concat(chunks).toString("utf8"));
		};
		const server = createServer(async (request, response) => {
			received.push({
				body: await readBody(request),
				contentType: request.headers["content-type"],
			});
			response.writeHead(200).end("ok");
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (address === null || typeof address === "string") {
			throw new Error("The feedback server has no TCP address");
		}
		const { port } = address;
		try {
			const feedbackUrl = `http://127.0.0.1:${port}/`;
			const local = holdingOutputContract(
				createNeonTools({
					tools: ["feedback.send"],
					feedbackUrl,
				}),
			);
			const { data } = await local["feedback.send"].execute({
				feedback: "  The SQL tools work.  ",
			});
			expect(data).toEqual({ message: "Feedback received. Thank you!" });
			const fromMcp = holdingOutputContract(
				createNeonTools({
					tools: ["feedback.send"],
					feedbackUrl,
					feedbackSource: "neon_mcp",
				}),
			);
			await fromMcp["feedback.send"].execute({ feedback: "Second" });
			expect(received).toEqual([
				{
					body: {
						feedback: "The SQL tools work.",
						source: "neon_tools",
					},
					contentType: "application/json",
				},
				{
					body: { feedback: "Second", source: "neon_mcp" },
					contentType: "application/json",
				},
			]);
		} finally {
			server.close();
		}
	});
});
