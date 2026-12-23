import { expect, test } from "vitest";
import { readSchema, rehearseMigration } from "../src/index.js";
import { testPool } from "./pool.js";

const setup = `
	CREATE TYPE status AS ENUM ('todo', 'done');
	CREATE DOMAIN state AS status;
	CREATE DOMAIN kind AS state;
	CREATE SCHEMA billing;
	CREATE TABLE billing.invoices (id int PRIMARY KEY);
	CREATE TABLE tasks (
		id int PRIMARY KEY,
		title varchar(100) NOT NULL,
		"dueDate" date,
		status status NOT NULL DEFAULT 'todo',
		price numeric(10, 2),
		rank smallint,
		codes varchar(10)[],
		due timestamp,
		kind kind
	);
`;

/** What each migration breaks. A migration is a list of statements. */
async function breaking(
	migrations: string[][],
	transaction: "all" | "each" | "none" = "all",
) {
	const pool = await testPool(setup);
	const reports = await rehearseMigration(pool, {
		migrations: migrations.map((statements, i) => ({
			name: `000${i + 1}`,
			statements,
		})),
		transaction,
	});
	return reports.map(({ breaking }) => breaking);
}

test.each([
	[
		"a renamed column",
		'ALTER TABLE tasks RENAME COLUMN title TO "newTitle"',
		{
			change: "renamed",
			table: "tasks",
			column: "title",
			to: '"newTitle"',
		},
	],
	[
		"a removed column",
		'ALTER TABLE tasks DROP COLUMN "dueDate"',
		{ change: "removed", table: "tasks", column: '"dueDate"' },
	],
	[
		"a renamed table",
		"ALTER TABLE tasks RENAME TO todos",
		{ change: "renamed", table: "tasks", to: "todos" },
	],
	[
		"a table in another schema",
		"ALTER TABLE billing.invoices SET SCHEMA public",
		{ change: "renamed", table: "billing.invoices", to: "invoices" },
	],
	[
		"a removed table",
		"DROP TABLE billing.invoices",
		{ change: "removed", table: "billing.invoices" },
	],
	[
		"another type",
		"ALTER TABLE tasks ALTER COLUMN rank TYPE text",
		{
			change: "retyped",
			table: "tasks",
			column: "rank",
			from: "smallint",
			to: "text",
		},
	],
	[
		"a shorter text",
		"ALTER TABLE tasks ALTER COLUMN title TYPE varchar(50)",
		{
			change: "retyped",
			table: "tasks",
			column: "title",
			from: "character varying(100)",
			to: "character varying(50)",
		},
	],
	[
		"another scale",
		"ALTER TABLE tasks ALTER COLUMN price TYPE numeric(12, 4)",
		{
			change: "retyped",
			table: "tasks",
			column: "price",
			from: "numeric(10,2)",
			to: "numeric(12,4)",
		},
	],
	[
		"a renamed enum value",
		"ALTER TYPE status RENAME VALUE 'done' TO 'closed'",
		{
			change: "retyped",
			table: "tasks",
			column: "status",
			from: "status (todo, done)",
			to: "status (todo, closed)",
		},
		{
			change: "retyped",
			table: "tasks",
			column: "kind",
			from: "kind (todo, done)",
			to: "kind (todo, closed)",
		},
	],
	[
		"a domain that became required",
		"ALTER DOMAIN state SET NOT NULL",
		{ change: "required", table: "tasks", column: "kind" },
	],
	[
		"a column that became required",
		'ALTER TABLE tasks ALTER COLUMN "dueDate" SET NOT NULL',
		{ change: "required", table: "tasks", column: '"dueDate"' },
	],
	[
		"a required column that lost its default",
		"ALTER TABLE tasks ALTER COLUMN status DROP DEFAULT",
		{ change: "required", table: "tasks", column: "status" },
	],
	[
		"a new required column",
		"ALTER TABLE tasks ADD COLUMN owner_id text NOT NULL",
		{ change: "required", table: "tasks", column: "owner_id" },
	],
])("%s breaks the deployed code", async (_case, statement, ...changes) => {
	expect(await breaking([[statement]])).toEqual([changes]);
});

test("additions and wider types break nothing", async () => {
	expect(
		await breaking([
			[
				"CREATE TABLE notes (id int PRIMARY KEY, body text NOT NULL)",
				"ALTER TABLE tasks ADD COLUMN note text",
				"ALTER TABLE tasks ADD COLUMN done boolean NOT NULL DEFAULT false",
				"ALTER TABLE tasks ADD COLUMN n int NOT NULL GENERATED ALWAYS AS IDENTITY",
				"ALTER TABLE tasks ALTER COLUMN title TYPE text",
				"ALTER TABLE tasks ALTER COLUMN rank TYPE int",
				"ALTER TABLE tasks ALTER COLUMN price TYPE numeric(12, 2)",
				"ALTER TABLE tasks ALTER COLUMN codes TYPE varchar(20)[]",
				"ALTER TABLE tasks ALTER COLUMN due TYPE timestamp(6)",
				"ALTER TABLE tasks ALTER COLUMN title DROP NOT NULL",
				"ALTER TABLE tasks ALTER COLUMN title TYPE varchar",
				"ALTER TYPE status ADD VALUE 'blocked'",
				"ALTER TYPE status RENAME TO task_status",
				"CREATE INDEX ON tasks (title)",
			],
		]),
	).toEqual([[]]);
});

test("an enum that is created again with every value breaks nothing", async () => {
	const replace = (values: string) => [
		"ALTER TABLE tasks ALTER COLUMN status DROP DEFAULT",
		"ALTER TYPE status RENAME TO status_old",
		`CREATE TYPE status AS ENUM (${values})`,
		"ALTER TABLE tasks ALTER COLUMN status TYPE status USING status::text::status",
		"ALTER TABLE tasks ALTER COLUMN status SET DEFAULT 'todo'",
	];
	expect(await breaking([replace("'todo', 'done', 'blocked'")])).toEqual([
		[],
	]);
	expect(await breaking([replace("'todo'")])).toMatchObject([
		[{ change: "retyped", to: "status (todo)" }],
	]);
});

test("a domain is compared by the type below it", async () => {
	const pool = await testPool(`
		CREATE DOMAIN code AS varchar(20);
		CREATE TABLE coupons (code code, codes code[], note varchar(20), notes varchar(20)[]);
	`);
	const [report] = await rehearseMigration(pool, {
		migrations: [
			{
				name: "0001",
				statements: [
					"ALTER TABLE coupons ALTER COLUMN note TYPE code",
					"ALTER TABLE coupons ALTER COLUMN notes TYPE code[]",
					"ALTER DOMAIN code RENAME TO code_old",
					"CREATE DOMAIN code AS varchar(5)",
					"ALTER TABLE coupons ALTER COLUMN code TYPE code",
					"ALTER TABLE coupons ALTER COLUMN codes TYPE code[]",
				],
			},
		],
	});
	const [from, to] = [20, 5].map((n) => `character varying(${n})`);
	expect(report?.breaking).toMatchObject([
		{ column: "code", from: `code (${from})`, to: `code (${to})` },
		{ column: "codes", from: `code[] (${from})`, to: `code[] (${to})` },
		// node-postgres returns an array of a domain as a string.
		{ column: "notes", from: `${from}[]`, to: "code_old[]" },
	]);
});

test("a view with the old name stands in for a renamed table", async () => {
	const rename = "ALTER TABLE tasks RENAME TO todos";
	const view = "CREATE VIEW tasks AS SELECT * FROM todos";
	expect(await breaking([[rename, view]])).toEqual([[]]);
	const partial = "CREATE VIEW tasks AS SELECT id, title FROM todos";
	expect(await breaking([[rename, partial]])).toMatchObject([
		[
			{ change: "removed", column: '"dueDate"' },
			{ change: "removed", column: "status" },
			{ change: "removed", column: "price" },
			{ change: "removed", column: "rank" },
			{ change: "removed", column: "codes" },
			{ change: "removed", column: "due" },
			{ change: "removed", column: "kind" },
		],
	]);
});

test("each change is reported under its migration, once, and compared with what is deployed", async () => {
	expect(
		await breaking([
			["ALTER TABLE tasks ADD COLUMN draft text"],
			// Nothing deployed uses `draft`.
			["ALTER TABLE tasks RENAME COLUMN draft TO body"],
			["ALTER TABLE tasks RENAME COLUMN title TO name"],
			[
				"ALTER TABLE tasks DROP COLUMN name",
				"DROP TABLE billing.invoices",
			],
		]),
	).toEqual([
		[],
		[],
		[{ change: "renamed", table: "tasks", column: "title", to: "name" }],
		[{ change: "removed", table: "billing.invoices" }],
	]);
});

test("separate calls compare with the schema that is deployed", async () => {
	const pool = await testPool(setup);
	const deployed = await readSchema(pool);
	const run = async (statement: string) => {
		const [report] = await rehearseMigration(pool, {
			migrations: [{ name: "0001", statements: [statement] }],
			deployed,
		});
		return report?.breaking;
	};
	expect(await run("ALTER TABLE tasks ADD COLUMN draft text")).toEqual([]);
	expect(await run("ALTER TABLE tasks DROP COLUMN draft")).toEqual([]);
	expect(await run("ALTER TABLE tasks RENAME COLUMN title TO name")).toEqual([
		{ change: "renamed", table: "tasks", column: "title", to: "name" },
	]);
	expect(await run("ALTER TABLE tasks DROP COLUMN name")).toEqual([]);
});

test("a migration that changes the search path breaks nothing", async () => {
	expect(await breaking([["SET search_path = ''"]])).toEqual([[]]);
});

test("a change that is undone later counts only when it was committed in between", async () => {
	const migrations = [
		["ALTER TABLE tasks RENAME COLUMN title TO name"],
		["ALTER TABLE tasks RENAME COLUMN name TO title"],
	];
	expect(await breaking(migrations, "all")).toEqual([[], []]);
	for (const transaction of ["each", "none"] as const) {
		expect(await breaking(migrations, transaction)).toMatchObject([
			[{ change: "renamed", column: "title", to: "name" }],
			[],
		]);
	}
	const [inOneFile] = await breaking(
		[
			[
				'ALTER TABLE tasks ALTER COLUMN "dueDate" SET NOT NULL',
				'ALTER TABLE tasks ALTER COLUMN "dueDate" SET DEFAULT now()',
			],
		],
		"none",
	);
	expect(inOneFile).toMatchObject([{ change: "required" }]);
});

test("in one transaction, a change that is undone and made again is reported once", async () => {
	const type = "ALTER TABLE tasks ALTER COLUMN rank TYPE";
	expect(
		await breaking([
			["ALTER TABLE tasks RENAME COLUMN title TO name", `${type} text`],
			["ALTER TABLE tasks RENAME COLUMN name TO title"],
			["ALTER TABLE tasks DROP COLUMN title", `${type} date USING now()`],
		]),
	).toMatchObject([
		[{ change: "retyped", column: "rank", to: "text" }],
		[],
		[{ change: "removed", column: "title" }],
	]);
});

test("a table can become a partition", async () => {
	expect(
		await breaking([
			[
				"ALTER TABLE tasks RENAME TO tasks_1",
				"CREATE TABLE tasks (LIKE tasks_1 INCLUDING DEFAULTS) PARTITION BY RANGE (id)",
				"ALTER TABLE tasks ATTACH PARTITION tasks_1 DEFAULT",
			],
			[
				"CREATE TABLE all_invoices (id int) PARTITION BY RANGE (id)",
				"ALTER TABLE all_invoices ATTACH PARTITION billing.invoices DEFAULT",
			],
		]),
	).toEqual([[], []]);
});

test("a partition can come and go", async () => {
	const pool = await testPool(`
		CREATE TABLE events (at date NOT NULL) PARTITION BY RANGE (at);
		CREATE TABLE events_1 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
	`);
	const [report] = await rehearseMigration(pool, {
		migrations: [{ name: "0001", statements: ["DROP TABLE events_1"] }],
	});
	expect(report?.breaking).toEqual([]);
});
