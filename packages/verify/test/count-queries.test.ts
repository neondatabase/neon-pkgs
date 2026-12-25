import type { Pool, PoolClient } from "pg";
import { expect, test } from "vitest";
import { countQueries, InconclusiveError } from "../src/index.js";
import { testPool } from "./pool.js";

const tasks = `
	CREATE TABLE tasks (id int PRIMARY KEY, title text NOT NULL UNIQUE);
	INSERT INTO tasks SELECT n, 'Task ' || n FROM generate_series(1, 100) AS n;
`;

const listOneByOne = async (pool: Pool, limit: number) => {
	const { rows } = await pool.query<{ id: number }>(
		"SELECT id FROM tasks ORDER BY id LIMIT $1",
		[limit],
	);
	for (const { id } of rows) {
		await pool.query("SELECT * FROM tasks WHERE id = $1", [id]);
	}
};
const list = (pool: Pool, limit: number) =>
	pool.query("SELECT * FROM tasks ORDER BY id LIMIT $1", [limit]);

test("known failure: a query per row grows with the page size", async () => {
	const pool = await testPool(tasks);
	expect(await countQueries(pool, () => listOneByOne(pool, 5))).toBe(6);
	expect(await countQueries(pool, () => listOneByOne(pool, 50))).toBe(51);
});

test("control: one query takes the same count at every page size", async () => {
	const pool = await testPool(tasks);
	expect(await countQueries(pool, () => list(pool, 5))).toBe(1);
	expect(await countQueries(pool, () => list(pool, 50))).toBe(1);
});

test("a transaction, a multi-statement string and a failed statement all count", async () => {
	const pool = await testPool(tasks);
	const statements = await countQueries(pool, async () => {
		const client = await pool.connect();
		await client.query("BEGIN");
		await client.query("SELECT 1; SELECT 2");
		await client.query("COMMIT");
		client.release();
		await pool
			.query("INSERT INTO tasks VALUES (101, 'Task 1')")
			.catch(() => {});
	});
	expect(statements).toBe(5);
});

test("parallel queries on several connections count once each", async () => {
	const pool = await testPool(tasks, { max: 3 });
	const statements = await countQueries(pool, () =>
		Promise.all(Array.from({ length: 9 }, () => list(pool, 1))),
	);
	expect(statements).toBe(9);
});

test("a call that uses another connection is inconclusive", async () => {
	const pool = await testPool(tasks);
	const counting = countQueries(pool, async () => {});
	await expect(counting).rejects.toBeInstanceOf(InconclusiveError);
	await expect(counting).rejects.toThrow("none went through this pool");
});

test("a query still running when the call returns is inconclusive", async () => {
	const pool = await testPool(tasks);
	let late: Promise<unknown> | undefined;
	await expect(
		countQueries(pool, async () => {
			await list(pool, 1);
			late = pool.query("SELECT pg_sleep(0.05)");
		}),
	).rejects.toThrow("still running");
	await late;
	expect(await countQueries(pool, () => list(pool, 1))).toBe(1);
});

test("a client released while its query runs is inconclusive", async () => {
	const pool = await testPool(tasks);
	let late: Promise<unknown> | undefined;
	await expect(
		countQueries(pool, async () => {
			const client = await pool.connect();
			await client.query("SELECT 1");
			late = client.query("SELECT pg_sleep(0.05)");
			client.release();
		}),
	).rejects.toThrow("still running");
	await late;
});

test("a query that follows a failed one and outlives the call is inconclusive", async () => {
	const pool = await testPool(tasks);
	let late: Promise<unknown> | undefined;
	await expect(
		countQueries(pool, async () => {
			const client = await pool.connect();
			await client.query("SELECT 1 / 0").catch(() => {});
			late = client.query("SELECT pg_sleep(0.15)");
			client.release();
		}),
	).rejects.toThrow("still running");
	await late;
});

test("a connection closed during a query is inconclusive", async () => {
	const pool = await testPool(tasks);
	await expect(
		countQueries(pool, async () => {
			const client = await pool.connect();
			await client.query("SELECT 1");
			const interrupted = client
				.query("SELECT pg_sleep(1)")
				.catch(() => {});
			client.release(true);
			await interrupted;
		}),
	).rejects.toThrow("closed while it ran a query");
});

test("a pool with a client checked out is inconclusive", async () => {
	const pool = await testPool(tasks);
	const client = await pool.connect();
	await expect(countQueries(pool, () => list(pool, 1))).rejects.toThrow(
		"already in use",
	);
	client.release();
});

test("setup SQL on a new connection is inconclusive until the pool is warm", async () => {
	const pool = await testPool(tasks, { max: 1 });
	pool.on("connect", (client: PoolClient) => {
		client.query("SET TIME ZONE 'UTC'").catch(() => {});
	});
	await expect(countQueries(pool, () => list(pool, 1))).rejects.toThrow(
		"Run a query on the pool first",
	);
	expect(await countQueries(pool, () => list(pool, 1))).toBe(1);
});

test("a call that throws keeps its error and leaves nothing attached", async () => {
	const pool = await testPool(tasks);
	await expect(
		countQueries(pool, async () => {
			await list(pool, 1);
			throw new Error("from the call");
		}),
	).rejects.toThrow("from the call");
	expect(pool.listenerCount("acquire")).toBe(0);
	expect(await countQueries(pool, () => list(pool, 1))).toBe(1);
});
