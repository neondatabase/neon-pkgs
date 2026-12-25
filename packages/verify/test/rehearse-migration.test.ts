import { expect, test } from "vitest";
import {
	InconclusiveError,
	MigrationStatementError,
	rehearseMigration,
} from "../src/index.js";
import { testPool } from "./pool.js";

const tasks = (rows: number) => `
	CREATE TABLE projects (id int PRIMARY KEY);
	CREATE TABLE tasks (id int PRIMARY KEY, status text NOT NULL, project_id int);
	INSERT INTO tasks SELECT n, n::text FROM generate_series(1, ${rows}) AS n;
`;
const rewrite =
	"ALTER TABLE tasks ALTER COLUMN status TYPE int USING status::int";
const addColumn = "ALTER TABLE tasks ADD COLUMN due_date date";

test("known failure: a type change blocks writes while it rewrites the table", async () => {
	const pool = await testPool(tasks(1_000_000));
	const start = performance.now();
	const [report] = await rehearseMigration(pool, {
		migrations: [{ name: "0008_task_status", statements: [rewrite] }],
	});
	const elapsed = performance.now() - start;
	expect(report?.name).toBe("0008_task_status");
	expect(report?.blocked).toEqual([
		{ statement: rewrite, table: "tasks", ms: expect.any(Number) },
	]);
	const ms = report?.blocked[0]?.ms ?? 0;
	expect(ms).toBeGreaterThan(elapsed / 2);
	expect(ms).toBeLessThanOrEqual(elapsed);
});

test("control: adding a nullable column to the same table blocks writes only briefly", async () => {
	const pool = await testPool(tasks(1_000_000));
	const [report] = await rehearseMigration(pool, {
		migrations: [{ name: "0007_add_due_date", statements: [addColumn] }],
	});
	expect(report?.blocked).toHaveLength(1);
	expect(report?.blocked[0]?.ms).toBeLessThan(200);
	const { rows } = await pool.query(
		"SELECT due_date FROM tasks WHERE id = 1",
	);
	expect(rows).toEqual([{ due_date: null }]);
});

const slowAfterLock = [
	{ name: "0001", statements: [addColumn] },
	{ name: "0002", statements: ["SELECT pg_sleep(0.4)"] },
];

test("a lock is charged to the statement that took it, and names the one that prolonged it", async () => {
	const pool = await testPool(tasks(1));
	const [first, second] = await rehearseMigration(pool, {
		migrations: slowAfterLock,
	});
	expect(first?.blocked).toMatchObject([{ statement: addColumn }]);
	expect(first?.blocked[0]?.ms).toBeGreaterThanOrEqual(400);
	expect(first?.blocked[0]?.ms).toBeLessThan(700);
	expect(first?.blocked[0]?.prolongedBy).toEqual({
		migration: "0002",
		statement: "SELECT pg_sleep(0.4)",
		ms: expect.closeTo(400, -2),
	});
	expect(second?.blocked).toEqual([]);
});

test("the slowest of the later statements is named, and none when the first one is slower", async () => {
	const pool = await testPool(tasks(1));
	const sleepAndLock =
		"DO $$ BEGIN LOCK TABLE projects IN SHARE MODE; PERFORM pg_sleep(0.5); END $$";
	const [report] = await rehearseMigration(pool, {
		migrations: [
			{
				name: "0001",
				statements: [
					addColumn,
					"SELECT pg_sleep(0.1)",
					sleepAndLock,
					"SELECT pg_sleep(0.2)",
				],
			},
		],
	});
	expect(report?.blocked).toMatchObject([
		{ table: "tasks", prolongedBy: { statement: sleepAndLock } },
		{ table: "projects" },
	]);
	expect(report?.blocked[1]).not.toHaveProperty("prolongedBy");
	expect(report?.blocked[1]?.ms).toBeGreaterThanOrEqual(700);
});

test("a transaction per migration releases the lock before the next one", async () => {
	const pool = await testPool(tasks(1));
	const [first] = await rehearseMigration(pool, {
		migrations: slowAfterLock,
		transaction: "each",
	});
	expect(first?.blocked[0]?.ms).toBeLessThan(200);
	expect(first?.blocked[0]).not.toHaveProperty("prolongedBy");
});

test("the time spent sampling between statements is not charged to a lock", async () => {
	const pool = await testPool(tasks(1));
	const [report] = await rehearseMigration(pool, {
		migrations: [
			{
				name: "0001",
				statements: [
					addColumn,
					...Array.from({ length: 200 }, () => "SELECT 1"),
				],
			},
		],
	});
	expect(report?.blocked[0]?.ms).toBeLessThan(300);
});

test("without a transaction, a plain index blocks writes and a concurrent one does not", async () => {
	const pool = await testPool(tasks(1_000_000));
	const plain = "CREATE INDEX tasks_status ON tasks (status)";
	const concurrent =
		"CREATE INDEX CONCURRENTLY tasks_status_2 ON tasks (status)";
	const [first, second] = await rehearseMigration(pool, {
		migrations: [
			{ name: "plain", statements: [plain] },
			{ name: "concurrent", statements: [concurrent] },
		],
		transaction: "none",
	});
	expect(first?.blocked).toMatchObject([
		{ statement: plain, table: "tasks" },
	]);
	expect(first?.blocked[0]?.ms).toBeGreaterThan(50);
	expect(second?.blocked).toEqual([]);
});

test("without a transaction, even the briefest lock is reported", async () => {
	const pool = await testPool(tasks(1));
	const [report] = await rehearseMigration(pool, {
		migrations: [
			{
				name: "0001",
				statements: Array.from(
					{ length: 30 },
					(_, i) => `ALTER TABLE tasks ADD COLUMN c${i} int`,
				),
			},
		],
		transaction: "none",
	});
	expect(report?.blocked).toHaveLength(30);
});

test("without a transaction, a procedure can commit", async () => {
	const pool = await testPool(`${tasks(1)}
		CREATE PROCEDURE add_task() LANGUAGE plpgsql AS $$
		BEGIN INSERT INTO tasks VALUES (nextval('ids'), '2'); COMMIT; END $$;
		CREATE SEQUENCE ids START 2;
	`);
	await rehearseMigration(pool, {
		migrations: [
			{ name: "0001", statements: ["-- add one\nCALL add_task()"] },
		],
		transaction: "none",
	});
	// It ran once, or the sequence would be further along.
	const { rows } = await pool.query("SELECT max(id) AS id FROM tasks");
	expect(rows).toEqual([{ id: 2 }]);
});

test("a foreign key names both tables, and a new table is left out", async () => {
	const pool = await testPool(tasks(1));
	const key =
		"ALTER TABLE tasks ADD FOREIGN KEY (project_id) REFERENCES projects (id)";
	const [report] = await rehearseMigration(pool, {
		migrations: [
			{
				name: "0001",
				statements: ["CREATE TABLE notes (id int PRIMARY KEY)", key],
			},
		],
	});
	expect(report?.blocked.map(({ table }) => table).sort()).toEqual([
		"projects",
		"tasks",
	]);
});

test("a failing statement names its migration and leaves the transaction closed", async () => {
	const pool = await testPool(tasks(1));
	const rehearsal = rehearseMigration(pool, {
		migrations: [
			{ name: "0001", statements: [addColumn] },
			{
				name: "0002",
				statements: ["ALTER TABLE missing ADD COLUMN a int"],
			},
		],
	});
	await expect(rehearsal).rejects.toBeInstanceOf(MigrationStatementError);
	await expect(rehearsal).rejects.toMatchObject({
		cause: { code: "42P01" },
		message: 'Migration 0002 failed: relation "missing" does not exist',
		migration: "0002",
	});
	const { rows } = await pool.query(
		"SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
	);
	expect(rows).toEqual([{ open: 0 }]);
});

test("a slow network does not make quick statements look blocking", async () => {
	const pool = await testPool(tasks(1), { roundTripMs: 200 });
	const statements = Array.from(
		{ length: 9 },
		(_, i) => `ALTER TABLE tasks ADD COLUMN extra_${i} int`,
	);
	const [report] = await rehearseMigration(pool, {
		migrations: [{ name: "0001", statements }],
	});
	expect(report?.blocked).toHaveLength(1);
	expect(report?.blocked[0]?.ms).toBeLessThan(200);
});

test("a slow network does not hide or stretch a lock that blocks", async () => {
	const pool = await testPool(tasks(1), { roundTripMs: 200 });
	const [report] = await rehearseMigration(pool, {
		migrations: [
			{
				name: "0001",
				statements: [
					"ALTER TABLE tasks ADD COLUMN extra int",
					"SELECT pg_sleep(1.2)",
				],
			},
		],
	});
	const ms = report?.blocked[0]?.ms ?? 0;
	expect(ms).toBeGreaterThanOrEqual(1200);
	expect(ms).toBeLessThan(1400);
	expect(report?.blocked[0]?.prolongedBy?.ms).toBeGreaterThanOrEqual(1200);
});

test("a statement that nobody watched for a second is inconclusive", async () => {
	const pool = await testPool(tasks(1), { roundTripMs: 2400 });
	const lock =
		"DO $$ BEGIN LOCK TABLE tasks; PERFORM pg_sleep(0.1); COMMIT; PERFORM pg_sleep(3); END $$";
	await expect(
		rehearseMigration(pool, {
			migrations: [{ name: "0001", statements: [lock] }],
			transaction: "none",
		}),
	).rejects.toThrow("The locks went unobserved for");
});

test("losing the observing connection is inconclusive", async () => {
	const pool = await testPool(tasks(1));
	pool.on("error", () => {});
	const terminateOthers =
		"SELECT pg_terminate_backend(pid), pg_sleep(0.2) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()";
	await expect(
		rehearseMigration(pool, {
			migrations: [{ name: "0001", statements: [terminateOthers] }],
		}),
	).rejects.toBeInstanceOf(InconclusiveError);
});

test("a pool with one connection is refused", async () => {
	const pool = await testPool(tasks(1), { max: 1 });
	await expect(rehearseMigration(pool, { migrations: [] })).rejects.toThrow(
		"at least two connections",
	);
});
