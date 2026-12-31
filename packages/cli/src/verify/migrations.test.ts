import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { assertJournal, readMigrations } from "./migrations.js";

let cwd: string;

const write = (path: string, content: string) => {
	const file = join(cwd, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
};

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "neon-migrations-"));
});

afterEach(() => {
	rmSync(cwd, { recursive: true, force: true });
});

describe("readMigrations", () => {
	test("reads the folder and table drizzle.config.ts names", async () => {
		write(
			"drizzle.config.ts",
			`const out: string = "./db/migrations";
export default { out, migrations: { table: "applied", schema: "public" } };
`,
		);
		write(
			"db/migrations/meta/_journal.json",
			JSON.stringify({ entries: [{ idx: 0, when: 17, tag: "0000_a" }] }),
		);
		write(
			"db/migrations/0000_a.sql",
			"CREATE TABLE a (id int);--> statement-breakpoint\nCREATE TABLE b (id int);\n",
		);
		expect(await readMigrations(cwd, undefined)).toEqual({
			dir: join(cwd, "db/migrations"),
			oneTransaction: true,
			appliedTable: { schema: "public", table: "applied" },
			migrations: [
				{
					name: "0000_a",
					createdAt: 17,
					hash: expect.stringMatching(/^[0-9a-f]{64}$/),
					statements: [
						"CREATE TABLE a (id int);",
						"CREATE TABLE b (id int);",
					],
				},
			],
		});
	});

	test("--migrations keeps the table drizzle.config.ts sets for that directory", async () => {
		write(
			"drizzle.config.ts",
			'export default { out: "db", migrations: { table: "applied" } };\n',
		);
		for (const dir of ["db", "other"]) {
			write(`${dir}/meta/_journal.json`, '{ "entries": [] }');
		}
		expect((await readMigrations(cwd, "db")).appliedTable?.table).toBe(
			"applied",
		);
		expect((await readMigrations(cwd, "other")).appliedTable?.table).toBe(
			"__drizzle_migrations",
		);
	});

	test("reads .sql files in name order and splits them into statements", async () => {
		write("sql/002_b.sql", "SELECT ';'; SELECT 2");
		write("sql/001_a.sql", "SELECT 1;\n");
		write("sql/README.md", "notes");
		expect(await readMigrations(cwd, "sql")).toEqual({
			dir: join(cwd, "sql"),
			oneTransaction: false,
			migrations: [
				{ name: "001_a", statements: ["SELECT 1;"] },
				{ name: "002_b", statements: ["SELECT ';';", "SELECT 2"] },
			],
		});
	});

	test("says how to continue when there is nothing to read", async () => {
		await expect(readMigrations(cwd, undefined)).rejects.toThrow(
			"No drizzle.config.ts in this directory. Pass --migrations <dir>",
		);
		await expect(readMigrations(cwd, "sql")).rejects.toThrow(
			/^Can't read the --migrations directory\.$/,
		);
		mkdirSync(join(cwd, "empty"));
		await expect(readMigrations(cwd, "empty")).rejects.toThrow(
			"No .sql files in the --migrations directory.",
		);
		write("drizzle.config.ts", 'throw new Error("DATABASE_URL is unset");');
		await expect(readMigrations(cwd, undefined)).rejects.toThrow(
			/^Can't load drizzle\.config\.ts\.$/,
		);
	});
});

test("a project without migrations is fine where they are optional, one that lost them is not", async () => {
	expect(await readMigrations(cwd, undefined, true)).toMatchObject({
		migrations: [],
	});

	write("drizzle.config.ts", "export default {};");
	const source = await readMigrations(cwd, undefined, true);
	expect(source).toMatchObject({ migrations: [], lacksJournal: true });
	expect(() => assertJournal(source, [])).not.toThrow();
	const lost = "names a directory without meta/_journal.json";
	expect(() => assertJournal(source, [{ createdAt: 1, hash: "a" }])).toThrow(
		lost,
	);

	write("drizzle/0000_due.sql", "SELECT 1");
	await expect(readMigrations(cwd, undefined, true)).rejects.toThrow(lost);
});
