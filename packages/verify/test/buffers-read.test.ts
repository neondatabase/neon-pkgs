import type { PoolClient } from "pg";
import { expect, test } from "vitest";
import { buffersRead, InconclusiveError } from "../src/index.js";
import { testPool } from "./pool.js";

const table = `
	CREATE TABLE tasks (id int PRIMARY KEY, workspace_id int NOT NULL, title text NOT NULL);
`;
const index = "CREATE INDEX tasks_workspace ON tasks (workspace_id, id DESC);";

// Workspace 1 owns the oldest 20 tasks, so a scan by newest ID passes every other row first.
const seed = (client: PoolClient, first: number, last: number) =>
	client.query(
		`INSERT INTO tasks SELECT n, CASE WHEN n <= 20 THEN 1 ELSE 2 END, 'Task ' || n
		FROM generate_series($1::int, $2::int) AS n`,
		[first, last],
	);
const query = {
	text: "SELECT * FROM tasks WHERE workspace_id = $1 ORDER BY id DESC LIMIT 10",
	values: [1],
};
const sizes = [1_000, 10_000, 100_000];

test("known failure: without an index the buffers grow with the table", async () => {
	const pool = await testPool(table);
	const [small, , large] = await buffersRead(pool, { query, sizes, seed });
	expect(small?.size).toBe(1_000);
	expect(large?.buffers).toBeGreaterThan(20 * (small?.buffers ?? 0));
});

test("control: with an index the buffers stay under a fixed limit", async () => {
	const pool = await testPool(table + index);
	const results = await buffersRead(pool, { query, sizes, seed });
	expect(results.map(({ size }) => size)).toEqual(sizes);
	for (const { buffers } of results) expect(buffers).toBeLessThan(10);
});

test("the seeded rows are rolled back", async () => {
	const pool = await testPool(table, { max: 1 });
	await buffersRead(pool, { query, sizes: [10, 100], seed });
	const { rows } = await pool.query(
		"SELECT count(*)::int AS tasks FROM tasks",
	);
	expect(rows).toEqual([{ tasks: 0 }]);
});

test("a seed that stops growing the table is inconclusive", async () => {
	const pool = await testPool(table);
	const measuring = buffersRead(pool, {
		query,
		sizes: [10, 100],
		seed: async (client, first) => {
			if (first === 1) await seed(client, 1, 10);
		},
	});
	await expect(measuring).rejects.toBeInstanceOf(InconclusiveError);
	await expect(measuring).rejects.toThrow(
		"For size 100, `seed` added 0 of 90 rows to the tables that the query reads (tasks)",
	);
});

test("a seed that grows another table than the query reads is inconclusive", async () => {
	const pool = await testPool(
		`${table} CREATE TABLE other (id int); INSERT INTO tasks VALUES (1, 1, 'Task')`,
	);
	await expect(
		buffersRead(pool, {
			query,
			sizes: [100, 1_000],
			seed: (client, first, last) =>
				client.query(
					"INSERT INTO other SELECT generate_series($1::int, $2::int)",
					[first, last],
				),
		}),
	).rejects.toThrow(
		"For size 100, `seed` added 0 of 100 rows to the tables that the query reads (tasks)",
	);
});

test("rows seeded into pruned partitions count for the partitioned table", async () => {
	const pool = await testPool(`
		CREATE TABLE tasks (id int, workspace_id int NOT NULL, title text) PARTITION BY LIST (workspace_id);
		CREATE TABLE tasks_1 PARTITION OF tasks FOR VALUES IN (1);
		CREATE TABLE tasks_2 PARTITION OF tasks FOR VALUES IN (2);
	`);
	const [small, large] = await buffersRead(pool, {
		query,
		sizes: [1_000, 10_000],
		seed,
	});
	expect(large?.buffers).toBe(small?.buffers);
});

test("a query that reads no table is inconclusive", async () => {
	const pool = await testPool(table);
	await expect(
		buffersRead(pool, {
			query: { text: "SELECT 1" },
			sizes: [10, 100],
			seed,
		}),
	).rejects.toThrow("touched no buffers");
});

test("sizes must increase", async () => {
	const pool = await testPool(table);
	await expect(
		buffersRead(pool, { query, sizes: [100, 10], seed }),
	).rejects.toThrow("increasing order");
});
