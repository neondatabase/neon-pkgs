import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	runCliJson,
	spawnCli,
	uniqueProjectName,
	waitForProjectReady,
} from "./helpers.js";

const FLAG = { NEON_EXPERIMENTAL: "1" };

type Branch = { id: string; name: string };

describe.sequential("e2e — neon verify against the real API", () => {
	let projectId: string;
	let parent: Branch;
	let connectionString: string;
	let cwd: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-verify"),
		});
		const branches = await listBranches();
		[parent] = branches;
		const uri = await runCli(
			["connection-string", parent.id, "--project-id", projectId],
			{ json: false },
		);
		connectionString = uri.stdout.trim();
		await query(
			"CREATE TABLE tasks (id int PRIMARY KEY, status text NOT NULL)",
		);
		await query(
			"INSERT INTO tasks SELECT n, n::text FROM generate_series(1, 200000) n",
		);
		cwd = mkdtempSync(join(tmpdir(), "neon-verify-e2e-"));
	});

	afterAll(async () => {
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		if (projectId) await deleteProject(projectId);
	});

	const query = async (sql: string) => {
		const client = new pg.Client({ connectionString });
		await client.connect();
		try {
			return (await client.query(sql)).rows;
		} finally {
			await client.end();
		}
	};

	const listBranches = () =>
		runCliJson<Branch[]>(["branches", "list", "--project-id", projectId]);

	const migration = (name: string, sql: string) => {
		const dir = join(cwd, name);
		mkdirSync(dir);
		writeFileSync(join(dir, `${name}.sql`), sql);
		return [
			"verify",
			"--migration",
			"--migrations",
			name,
			"--project-id",
			projectId,
			"--branch",
			parent.id,
		];
	};

	/** The parent and every other branch are as they were. */
	const expectUntouched = async (before: Branch[]) => {
		expect((await listBranches()).map(({ id }) => id).sort()).toEqual(
			before.map(({ id }) => id).sort(),
		);
		expect(
			await query(
				"SELECT data_type FROM information_schema.columns WHERE table_name = 'tasks' ORDER BY ordinal_position",
			),
		).toEqual([{ data_type: "integer" }, { data_type: "text" }]);
	};

	it("passes a migration that blocks writes briefly", async () => {
		const before = await listBranches();
		const { code, stdout, stderr } = await runCli(
			migration("add_column", "ALTER TABLE tasks ADD COLUMN due date"),
			{ cwd, env: FLAG, json: false },
		);
		expect(stdout, stderr).toBe("add_column  ok\n");
		expect(code).toBe(0);
		await expectUntouched(before);
	});

	it("fails a migration that blocks writes longer than the limit, from a protected branch", async () => {
		const before = await listBranches();
		await protect(true);
		try {
			const { code, stdout } = await runCli(
				[
					...migration(
						"rewrite",
						"ALTER TABLE tasks ALTER COLUMN status TYPE int USING status::int",
					),
					"--max-blocked",
					"1ms",
				],
				{ cwd, env: FLAG },
			);
			expect(JSON.parse(stdout)).toMatchObject({
				status: "fail",
				checks: [
					{
						name: "rewrite",
						status: "fail",
						blocked: [
							{ table: "tasks", blocked_ms: expect.any(Number) },
						],
					},
				],
			});
			expect(code).toBe(1);
		} finally {
			await protect(false);
		}
		await expectUntouched(before);
	});

	it("fails a migration that breaks the deployed version until it is accepted by name", async () => {
		const before = await listBranches();
		const args = migration(
			"0001_expand",
			"CREATE TABLE notes (id int PRIMARY KEY, body text NOT NULL); ALTER TABLE tasks ADD COLUMN draft text;",
		);
		const write = (name: string, sql: string) =>
			writeFileSync(join(cwd, "0001_expand", `${name}.sql`), sql);
		// Only code that is not deployed yet can use "draft".
		write("0002_draft", "ALTER TABLE tasks RENAME COLUMN draft TO body");
		write("0003_state", "ALTER TABLE tasks RENAME COLUMN status TO state");
		write("0004_drop", "ALTER TABLE tasks DROP COLUMN state");
		const options = { cwd, env: FLAG };

		const failed = await runCli(args, options);
		const change = {
			change: "renamed",
			table: "tasks",
			column: "status",
			to: "state",
		};
		expect(JSON.parse(failed.stdout), failed.stderr).toMatchObject({
			status: "fail",
			checks: [
				{ name: "0001_expand", status: "ok", breaking: [] },
				{ name: "0002_draft", status: "ok", breaking: [] },
				{
					name: "0003_state",
					status: "fail",
					breaking: [change],
					reason: expect.stringContaining(
						"--accept-breaking=0003_state",
					),
				},
				{ name: "0004_drop", status: "ok", breaking: [] },
			],
		});
		expect(failed.code).toBe(1);

		const accept = (name: string) =>
			runCli([...args, "--accept-breaking", name], {
				...options,
				json: false,
			});
		const other = await accept("0004_drop");
		expect(other.stdout).toContain(
			'0003_state   FAIL  renames column "status" of "tasks" to "state"\n',
		);
		expect(other.code).toBe(1);
		const accepted = await accept("0003_state");
		expect(accepted.stdout, accepted.stderr).toBe(
			`0001_expand  ok
0002_draft   ok
0003_state   ok  renames column "status" of "tasks" to "state" (accepted)
0004_drop    ok
`,
		);
		expect(accepted.code).toBe(0);

		const unknown = await accept("0003");
		expect(unknown.stderr).toContain(
			"Not a migration of this project: 0003\n",
		);
		expect(unknown.stderr).not.toContain("Created branch");
		expect(unknown.code).toBe(1);
		await expectUntouched(before);
	});

	describe.sequential("a folder that differs from what the branch has applied", () => {
		const ADD_RANK = "ALTER TABLE tasks ADD COLUMN rank int";
		let app: string;

		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: app, encoding: "utf8" }).trim();
		const commit = (message: string) => {
			git("add", "-A");
			git("commit", "-qm", message);
			return git("rev-parse", "--short", "HEAD");
		};
		/** The folder as drizzle-kit writes it, with one entry a minute unless one has its second. */
		const generate = (migrations: [string, string, number?][]) => {
			const dir = join(app, "drizzle");
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(join(dir, "meta"), { recursive: true });
			const entries = migrations.map(([tag, sql, second], idx) => {
				writeFileSync(join(dir, `${tag}.sql`), sql);
				writeFileSync(
					join(dir, "meta", `000${idx}_snapshot.json`),
					"{}",
				);
				return {
					idx,
					when: Date.UTC(2026, 0, 2, 10, 0, second ?? idx * 60),
					tag,
				};
			});
			writeFileSync(
				join(dir, "meta", "_journal.json"),
				JSON.stringify({ entries }),
			);
			return entries.map(({ when, tag }) => ({
				when,
				hash: createHash("sha256")
					.update(readFileSync(join(dir, `${tag}.sql`)))
					.digest("hex"),
			}));
		};
		const verify = (...args: string[]) =>
			runCli(
				[
					"verify",
					...args,
					"--project-id",
					projectId,
					"--branch",
					parent.id,
				],
				{ cwd: app, env: FLAG, json: false },
			);

		beforeAll(async () => {
			app = join(cwd, "reverted");
			mkdirSync(app);
			writeFileSync(
				join(app, "drizzle.config.ts"),
				'export default { out: "drizzle" };',
			);
			git("init", "-q", "-b", "main");
			git("config", "user.name", "test");
			git("config", "user.email", "test@example.com");
			git("config", "commit.gpgsign", "false");
			git("config", "core.hooksPath", "/dev/null");
			generate([["0000_init", "SELECT 1"]]);
			commit("init");
			const applied = generate([
				["0000_init", "SELECT 1"],
				["0001_add_rank", ADD_RANK],
			]);
			await query("CREATE SCHEMA drizzle");
			await query(
				"CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)",
			);
			for (const { hash, when } of applied) {
				await query(
					`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('${hash}', ${when})`,
				);
			}
		});

		afterAll(async () => {
			await query("DROP SCHEMA IF EXISTS drizzle CASCADE");
		});

		it("warns when this checkout never had it", async () => {
			generate([["0000_init", "SELECT 1"]]);
			const { code, stdout, stderr } = await verify("--migration");
			expect(stdout, stderr).toBe("No pending migrations.\n");
			expect(code).toBe(0);
			expect(stderr).toContain(
				"WARNING: The branch has applied a migration that isn't in drizzle/, generated at 2026-01-02 10:01 UTC. If somebody else deployed it, pull their changes.",
			);
		});

		it("fails when this checkout removed it, before it runs the tests", async () => {
			generate([
				["0000_init", "SELECT 1"],
				["0001_add_rank", ADD_RANK],
			]);
			const added = commit("add a rank");
			const restore = `git checkout ${added} -- drizzle/0001_add_rank.sql drizzle/meta/0001_snapshot.json drizzle/meta/_journal.json`;
			git("revert", "--no-edit", "HEAD");
			const before = await listBranches();
			const { code, stdout } = await verify();
			expect(
				stdout,
			).toBe(`removed migration  FAIL          The branch has applied 0001_add_rank, which was removed from drizzle/.
                                 Restore it:
                                 ${restore}
                                 To roll back a deploy, revert the code and keep the migrations.
type check         inconclusive  not run, because a migration was removed
tests              inconclusive  not run, because a migration was removed
`);
			expect(code).toBe(1);
			await expectUntouched(before);

			execFileSync("sh", ["-c", restore], { cwd: app });
			const restored = await verify("--migration");
			expect(restored.stdout).toBe("No pending migrations.\n");
			expect(restored.stderr).not.toContain("WARNING");
			expect(restored.code).toBe(0);
		});

		it("fails when it has one that is older than the last applied one", async () => {
			const before = await listBranches();
			const [, { when, hash }] = generate([
				["0000_init", "SELECT 1"],
				["0001_add_due", "ALTER TABLE tasks ADD COLUMN due date", 30],
				["0001_add_rank", ADD_RANK, 60],
				["0002_later", "SELECT 2"],
			]);
			const { code, stdout, stderr } = await verify();
			expect(
				stdout,
				stderr,
			).toBe(`skipped migration  FAIL          0001_add_due is in drizzle/, but the branch never applied it. Drizzle skips it, because the branch has applied 0001_add_rank, which is newer.
                                 To apply it, first copy any SQL that you added to their files by hand. Delete it and the pending 0002_later: their .sql files, their snapshots and their entries in meta/_journal.json. meta/0001_snapshot.json must be the one generated with 0001_add_rank. If a merge kept the other one, restore it from the commit that added 0001_add_rank. Then generate your changes again with drizzle-kit.
                                 Only if the schema of ${parent.name} already has its changes, record it instead. Otherwise they are never applied:
                                 INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ('${hash}', ${when});
0002_later         inconclusive  not measured, because a migration before it was skipped
type check         inconclusive  not run, because a migration was skipped
tests              inconclusive  not run, because a migration was skipped
`);
			expect(code).toBe(1);
			await expectUntouched(before);
		});

		it("passes older ones that a baseline did not record", async () => {
			generate([
				["0000_init", "SELECT 1"],
				["0001_add_rank", ADD_RANK],
				["0002_later", "SELECT 2"],
			]);
			await query(
				`DELETE FROM drizzle.__drizzle_migrations WHERE created_at < ${Date.UTC(2026, 0, 2, 10, 1)}`,
			);
			const { code, stdout, stderr } = await verify("--migration");
			expect(stdout, stderr).toBe("0002_later  ok\n");
			expect(code).toBe(0);
		});
	});

	it("names the statement that took a lock and the one that made it last", async () => {
		const before = await listBranches();
		const { code, stdout, stderr } = await runCli(
			migration(
				"backfill",
				"ALTER TABLE tasks ADD COLUMN due date;\nSELECT pg_sleep(2);",
			),
			{ cwd, env: FLAG, json: false },
		);
		expect(stdout, stderr).toMatch(
			/^backfill {2}FAIL {2}blocked writes to "tasks" for 2(\.\d)? s\n +ALTER TABLE tasks ADD COLUMN due date;\n +The lock was held while a later statement ran for 2(\.\d)? s:\n +SELECT pg_sleep\(2\);\n$/,
		);
		expect(code).toBe(1);
		await expectUntouched(before);
	});

	it("deletes only the branch it created when interrupted", async () => {
		const before = await listBranches();
		const child = spawnCli(migration("slow", "SELECT pg_sleep(60)"), {
			cwd,
			env: FLAG,
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
			if (stderr.includes("Created branch") && !child.killed) {
				child.kill("SIGINT");
			}
		});
		const code = await new Promise((resolve) => child.on("close", resolve));
		expect(stderr).toMatch(
			/^Created branch (verify-\w+) .*\nDeleted branch \1\.\nERROR: Interrupted\.\n$/,
		);
		expect(code).toBe(130);
		await expectUntouched(before);
	});

	it("runs the tests on a migrated temporary branch, without a way to reach the linked one", async () => {
		const before = await listBranches();
		const app = join(cwd, "on-temporary");
		mkdirSync(join(app, "drizzle/meta"), { recursive: true });
		symlinkSync(
			resolve(import.meta.dirname, "../node_modules"),
			join(app, "node_modules"),
		);
		writeFileSync(join(app, "package.json"), '{ "type": "module" }');
		writeFileSync(
			join(app, "tsconfig.json"),
			'{ "compilerOptions": { "strict": true, "types": [] }, "include": ["index.ts"] }',
		);
		writeFileSync(join(app, "index.ts"), "export const one: number = 1;");
		writeFileSync(
			join(app, "drizzle.config.ts"),
			'export default { dialect: "postgresql" };',
		);
		writeFileSync(
			join(app, "drizzle/meta/_journal.json"),
			JSON.stringify({ entries: [{ tag: "0000_due", when: 1 }] }),
		);
		const sql = (statement: string) =>
			writeFileSync(join(app, "drizzle/0000_due.sql"), statement);
		sql("ALTER TABLE tasks ADD COLUMN due date");
		writeFileSync(
			join(app, ".env.local"),
			`DATABASE_URL="${connectionString}"\nOTHER_URL="${connectionString}"\nNEON_BRANCH_ID=${parent.id}\nNEON_AUTH_BASE_URL=https://auth.example\nNEON_API_KEY=napi_in_the_file\nMY_OWN=kept\n`,
		);
		const test = (last: string) =>
			writeFileSync(
				join(app, "app.test.js"),
				`import pg from "pg";
import { expect, test } from "vitest";
test("on the copy", async () => {
	process.loadEnvFile(".env.local"); // As a test setup does. It fills in what is unset.
	const env = process.env;
	expect(env.NEON_BRANCH_ID).not.toBe("${parent.id}");
	expect([env.OTHER_URL, env.NEON_AUTH_BASE_URL, env.MY_OWN]).toEqual(["postgresql://blocked-by-neon-verify.invalid", "https://blocked-by-neon-verify.invalid", "kept"]);
	expect(process.env.NEON_API_KEY).toBe("blocked-by-neon-verify");
	const { password } = new URL(env.DATABASE_URL);
	expect(password).not.toBe("${new URL(connectionString).password}");
	const client = new pg.Client({ connectionString: env.DATABASE_URL });
	await client.connect();
	const { rows } = await client.query("SELECT current_setting('neon.branch_id') AS id");
	expect(rows[0].id).toBe(env.NEON_BRANCH_ID);
	await client.query("INSERT INTO tasks (id, status, due) VALUES (0, 'new', now())");
	const applied = await client.query("SELECT created_at FROM drizzle.__drizzle_migrations");
	expect(applied.rows).toEqual([{ created_at: "1" }]);
	await client.end();
	${last}
});
`,
			);
		const args = [
			"verify",
			"--project-id",
			projectId,
			"--branch",
			parent.id,
		];
		const options = {
			cwd: app,
			contextFile: join(app, ".neon"),
			env: FLAG,
		};

		test("");
		await protect(true);
		try {
			const passed = await runCli(args, { ...options, json: false });
			expect(passed.stdout, passed.stderr).toBe(
				"0000_due    ok\ntype check  ok\ntests       ok\n",
			);
			expect(passed.stderr).toContain(
				"Blocked for the tests, because they reach more than this branch: ",
			);
			expect(passed.code).toBe(0);
		} finally {
			await protect(false);
		}
		await expectUntouched(before);

		test('throw new Error("no");');
		const failed = await runCli(args, options);
		expect(JSON.parse(failed.stdout), failed.stderr).toMatchObject({
			status: "fail",
			checks: [
				{ name: "0000_due", status: "ok" },
				{ name: "type check", status: "ok" },
				{ name: "tests", status: "fail" },
			],
		});
		expect(failed.code).toBe(1);
		await expectUntouched(before);

		// SIGTERM reaches only the CLI, so it has to stop the tests itself.
		test(
			'console.log("PIDS", process.ppid, process.pid); await new Promise((done) => setTimeout(done, 20_000));',
		);
		const child = spawnCli(args, options);
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
			if (stderr.includes("PIDS") && !child.killed) child.kill("SIGTERM");
		});
		const code = await new Promise((done) => child.on("close", done));
		expect(stderr).toMatch(
			/Deleted branch verify-\w+\.\nERROR: Interrupted/,
		);
		expect(code).toBe(143);
		const [, ...pids] = /PIDS (\d+) (\d+)/.exec(stderr) ?? [];
		expect(pids).toHaveLength(2);
		await vi.waitFor(() => {
			for (const pid of pids) {
				expect(() => process.kill(Number(pid), 0)).toThrow();
			}
		});
		await expectUntouched(before);

		sql("ALTER TABLE missing ADD COLUMN due date");
		const unapplied = await runCli(args, options);
		expect(JSON.parse(unapplied.stdout)).toMatchObject({
			status: "fail",
			checks: [
				{ name: "0000_due", status: "fail" },
				{ name: "type check", status: "inconclusive" },
				{ name: "tests", status: "inconclusive" },
			],
		});
		await expectUntouched(before);
	});

	it("runs the command after -- on the migrated branch instead of tsc and vitest", async () => {
		const before = await listBranches();
		const app = join(cwd, "own-command");
		mkdirSync(join(app, "drizzle/meta"), { recursive: true });
		symlinkSync(
			resolve(import.meta.dirname, "../node_modules"),
			join(app, "node_modules"),
		);
		writeFileSync(
			join(app, "package.json"),
			JSON.stringify({
				type: "module",
				scripts: { check: "node generate.js && tsc && node read.js" },
			}),
		);
		writeFileSync(
			join(app, "tsconfig.json"),
			'{ "compilerOptions": { "strict": true, "noEmit": true, "types": [] } , "include": ["*.ts"] }',
		);
		// As in Next.js, tsc fails until another tool has written the types.
		writeFileSync(
			join(app, "page.ts"),
			"export const page: PageProps = 1;",
		);
		writeFileSync(
			join(app, "generate.js"),
			`import { writeFileSync } from "node:fs";
writeFileSync("generated.d.ts", "type PageProps = number;");`,
		);
		writeFileSync(
			join(app, "read.js"),
			`import pg from "pg";
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query("SELECT due FROM tasks LIMIT 1");
await client.end();
process.exit(process.argv.includes("--fail") ? 3 : 0);`,
		);
		writeFileSync(
			join(app, "drizzle.config.ts"),
			'export default { dialect: "postgresql" };',
		);
		writeFileSync(
			join(app, "drizzle/meta/_journal.json"),
			JSON.stringify({ entries: [{ tag: "0000_due", when: 1 }] }),
		);
		const sql = (statement: string) =>
			writeFileSync(join(app, "drizzle/0000_due.sql"), statement);
		sql("ALTER TABLE tasks ADD COLUMN due date");
		const verify = (...args: string[]) =>
			runCli(
				[
					"verify",
					"--project-id",
					projectId,
					"--branch",
					parent.id,
					...args,
				],
				{
					cwd: app,
					contextFile: join(app, ".neon"),
					env: FLAG,
					json: false,
				},
			);

		const guessed = await verify();
		expect(guessed.stdout, guessed.stderr).toContain(
			"type check  FAIL  `tsc --noEmit` exited with 2\n",
		);
		expect(guessed.stdout).toContain("pass a command after --");
		expect(guessed.code).toBe(1);

		const passed = await verify("--", "npm", "run", "check");
		expect(passed.stdout, passed.stderr).toBe(
			"0000_due       ok\nnpm run check  ok\n",
		);
		expect(passed.code).toBe(0);

		const failed = await verify("--", "node", "read.js", "--fail");
		expect(failed.stdout, failed.stderr).toBe(
			"0000_due             ok\nnode read.js --fail  FAIL  exited with 3\n",
		);
		expect(failed.code).toBe(1);

		sql("ALTER TABLE missing ADD COLUMN due date");
		const unapplied = await verify("--", "node", "read.js");
		expect(unapplied.stdout).toContain(
			"node read.js  inconclusive  not run, because a migration was not applied\n",
		);
		expect(unapplied.code).toBe(1);
		await expectUntouched(before);
	});

	it("no test under Bun finds a way to the linked branch in the files that Bun loads", async () => {
		const before = await listBranches();
		// `.neon` is one level up, so the CLI itself reads none of the files that Bun loads here.
		const app = join(cwd, "bun-project/app");
		const write = (path: string, contents: string) => {
			mkdirSync(dirname(join(app, path)), { recursive: true });
			writeFileSync(join(app, path), contents);
		};
		for (const name of ["bun", "pg", "typescript"]) {
			mkdirSync(join(app, "node_modules"), { recursive: true });
			symlinkSync(
				resolve(import.meta.dirname, "../node_modules", name),
				join(app, "node_modules", name),
			);
		}
		write(
			"package.json",
			'{ "packageManager": "bun@1.4.4", "scripts": { "test": "bun test" } }',
		);
		write("tsconfig.json", '{ "files": ["index.ts"] }');
		write("index.ts", "export const one: number = 1;");
		write("drizzle.config.ts", 'export default { dialect: "postgresql" };');
		write("drizzle/0000_due.sql", "ALTER TABLE tasks ADD COLUMN due date");
		write(
			"drizzle/meta/_journal.json",
			JSON.stringify({ entries: [{ tag: "0000_due", when: 1 }] }),
		);
		const url = new URL(connectionString);
		const [endpoint, ...domain] = url.hostname.split(".");
		const reference = (name: string) => `\${${name}}`;
		write(
			".env",
			`DATABASE_URL="${url}"\nREPORTS_URL="${url}"\nCOLON_URL: ${url}\nNEON_API_KEY=napi_in_the_file\n`,
		);
		// In parts, so that no line of the file names the branch and its host together.
		write(
			".env.test",
			`ENDPOINT=${endpoint}\nSPLIT_URL=postgresql://${url.username}:${url.password}@${reference("ENDPOINT")}.${domain.join(".")}${url.pathname}?sslmode=require\nMY_OWN=kept\n`,
		);
		write(".env.test.local", `LOCAL_URL='${url}'\n`);
		write(".env.production", `ELSEWHERE_URL="${url}"\n`);
		write("other/.env", `ELSEWHERE_URL="${url}"\n`);
		write(
			"app.test.ts",
			`import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import pg from "pg";
const print = "console.log(JSON.stringify(process.env))";
const child = (cwd: string, NODE_ENV: string) =>
	JSON.parse(spawnSync(process.execPath, ["-e", print], { cwd, env: { ...process.env, NODE_ENV }, encoding: "utf8" }).stdout);
const environments = [process.env, child(".", "test"), child(".", "production"), child("other", "test")];
test("every connection string leads to the temporary branch", async () => {
	const { NEON_BRANCH_ID } = process.env;
	expect(NEON_BRANCH_ID).not.toBe("${parent.id}");
	const urls = environments.flatMap((env) => Object.values(env).filter((value) => value?.startsWith("postgres") && !value.includes("blocked-by-neon-verify")));
	expect(urls.length).toBeGreaterThan(0);
	for (const connectionString of new Set(urls)) {
		const client = new pg.Client({ connectionString });
		await client.connect();
		const { rows } = await client.query("SELECT current_setting('neon.branch_id') AS id");
		expect(rows).toEqual([{ id: NEON_BRANCH_ID }]);
		await client.query("INSERT INTO tasks (id, status, due) VALUES (-1, 'new', now()) ON CONFLICT DO NOTHING");
		await client.end();
	}
	for (const env of environments) {
		const { REPORTS_URL, COLON_URL, SPLIT_URL, LOCAL_URL, NEON_API_KEY, MY_OWN } = env;
		expect(env.ELSEWHERE_URL).toContain("blocked-by-neon-verify");
		for (const value of [REPORTS_URL, COLON_URL, SPLIT_URL, LOCAL_URL, NEON_API_KEY]) {
			expect(value).toContain("blocked-by-neon-verify");
		}
		expect(MY_OWN).toBe("kept");
	}
}, 30_000);`,
		);
		const verify = (...args: string[]) =>
			runCli(
				[
					"verify",
					"--project-id",
					projectId,
					"--branch",
					parent.id,
					...args,
				],
				{
					cwd: app,
					contextFile: join(cwd, "bun-project/.neon"),
					env: FLAG,
					json: false,
				},
			);

		const passed = await verify();
		expect(passed.stdout, passed.stderr).toBe(
			"0000_due    ok\ntype check  ok\ntests       ok\n",
		);
		expect(passed.stderr).toMatch(/Blocked for the tests.*SPLIT_URL/);
		expect(passed.code).toBe(0);
		for (const command of [
			["npm", "test"],
			["node_modules/bun/bin/bun.exe", "test"],
		]) {
			const { stdout, stderr } = await verify("--", ...command);
			expect(stdout, stderr).toMatch(/^0000_due .* ok\n.* ok\n$/);
		}
		expect(await query("SELECT id FROM tasks WHERE id = -1")).toEqual([]);
		await expectUntouched(before);

		// In place, only what belongs to another branch is left out.
		write(
			".env",
			"NEON_AUTH_BASE_URL=https://another-branch.example\nNEON_API_KEY=napi_in_the_file\nMY_OWN=kept\n",
		);
		write(
			"app.test.ts",
			`import { expect, test } from "bun:test";
test("env", () => {
	const { NEON_BRANCH_ID, NEON_AUTH_BASE_URL, NEON_API_KEY, MY_OWN } = process.env;
	expect([NEON_BRANCH_ID, NEON_AUTH_BASE_URL, NEON_API_KEY, MY_OWN]).toEqual(["${parent.id}", "https://blocked-by-neon-verify.invalid", "blocked-by-neon-verify", "kept"]);
});`,
		);
		const linked = await verify("--in-place", "--force");
		expect(linked.stdout, linked.stderr).toBe(
			"type check  ok\ntests       ok\n",
		);
	});

	it("runs the type check and tests with only the linked branch's environment", async () => {
		const app = join(cwd, "app");
		mkdirSync(app);
		// Supplies typescript and vitest.
		symlinkSync(
			resolve(import.meta.dirname, "../node_modules"),
			join(app, "node_modules"),
		);
		writeFileSync(join(app, "package.json"), '{ "type": "module" }');
		writeFileSync(
			join(app, "tsconfig.json"),
			'{ "compilerOptions": { "strict": true, "types": [] }, "include": ["index.ts"] }',
		);
		writeFileSync(join(app, "index.ts"), "export const one: number = 1;");
		writeFileSync(
			join(app, ".env.local"),
			"NEON_AUTH_BASE_URL=https://another-branch.example\nMY_OWN=kept\n",
		);
		writeFileSync(
			join(app, "app.test.js"),
			`import { expect, test } from "vitest";
test("env", () => {
	const { NEON_BRANCH_ID, NEON_AUTH_BASE_URL, NEON_API_KEY, MY_OWN } = process.env;
	expect({ NEON_BRANCH_ID, NEON_AUTH_BASE_URL, NEON_API_KEY, MY_OWN }).toEqual({
		NEON_BRANCH_ID: "${parent.id}",
		NEON_AUTH_BASE_URL: "https://blocked-by-neon-verify.invalid",
		NEON_API_KEY: "blocked-by-neon-verify",
		MY_OWN: "kept",
	});
});
`,
		);
		const args = [
			"verify",
			"--in-place",
			"--force",
			"--project-id",
			projectId,
			"--branch",
			parent.id,
		];
		const options = {
			cwd: app,
			contextFile: join(app, ".neon"),
			env: FLAG,
		};

		const passed = await runCli(args, options);
		expect(JSON.parse(passed.stdout), passed.stderr).toEqual({
			status: "ok",
			checks: [
				{ name: "type check", status: "ok" },
				{ name: "tests", status: "ok" },
			],
		});
		expect(passed.code).toBe(0);

		writeFileSync(join(app, "index.ts"), 'export const one: number = "1";');
		rmSync(join(app, "app.test.js"));
		const failed = await runCli(args, options);
		expect(JSON.parse(failed.stdout)).toMatchObject({
			status: "fail",
			checks: [{ status: "fail" }, { status: "fail" }],
		});
		expect(failed.code).toBe(1);
	});

	const protect = async (value: boolean) => {
		await apiRequest(`/projects/${projectId}/branches/${parent.id}`, {
			method: "PATCH",
			body: { branch: { protected: value } },
		});
		await waitForProjectReady(projectId);
	};
});
