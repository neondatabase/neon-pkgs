import type { Pool } from "pg";
import { expect, test } from "vitest";
import { InconclusiveError, race } from "../src/index.js";
import { testPool } from "./pool.js";

const seats = `
	CREATE TABLE workspaces (id int PRIMARY KEY, seats int NOT NULL);
	CREATE TABLE members (workspace_id int NOT NULL, name text NOT NULL);
	INSERT INTO workspaces VALUES (1, 1);
`;

const join = (pool: Pool, name: string, read: string) => async () => {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		const { rows } = await client.query<{ free: number }>(read);
		const free = rows[0]?.free ?? 0;
		if (free < 1) {
			await client.query("ROLLBACK");
			return 409;
		}
		await client.query("INSERT INTO members VALUES (1, $1)", [name]);
		await client.query("UPDATE workspaces SET seats = $1 WHERE id = 1", [
			free - 1,
		]);
		await client.query("COMMIT");
		return 201;
	} finally {
		client.release();
	}
};

const raceForSeat = (pool: Pool, read: string) =>
	race(pool, {
		hold: (client) =>
			client.query("SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE"),
		calls: [join(pool, "ana", read), join(pool, "ben", read)],
	});

test("known failure: a read without a lock sells the last seat twice", async () => {
	const pool = await testPool(seats);
	const results = await raceForSeat(
		pool,
		"SELECT seats AS free FROM workspaces WHERE id = 1",
	);
	expect(results).toEqual([201, 201]);
});

test("control: a locking read sells the last seat once", async () => {
	const pool = await testPool(seats);
	const results = await raceForSeat(
		pool,
		"SELECT seats AS free FROM workspaces WHERE id = 1 FOR UPDATE",
	);
	expect(results.sort()).toEqual([201, 409]);
	const { rows } = await pool.query(
		"SELECT count(*)::int AS members FROM members",
	);
	expect(rows).toEqual([{ members: 1 }]);
});

test("calls on another pool still count as waiting", async () => {
	const pool = await testPool(seats, { max: 1 });
	const { Pool: PgPool } = await import("pg");
	const app = new PgPool({ ...pool.options, max: 2 });
	try {
		const update = () =>
			app.query("UPDATE workspaces SET seats = seats + 1 WHERE id = 1");
		await race(pool, {
			hold: (client) =>
				client.query(
					"SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE",
				),
			calls: [update, update],
		});
		const { rows } = await pool.query("SELECT seats FROM workspaces");
		expect(rows).toEqual([{ seats: 3 }]);
	} finally {
		await app.end();
	}
});

test("calls that never contend are inconclusive", async () => {
	const pool = await testPool(seats);
	const read = () => pool.query("SELECT 1 FROM workspaces");
	const racing = race(pool, {
		hold: (client) =>
			client.query("SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE"),
		calls: [read, read],
	});
	await expect(racing).rejects.toBeInstanceOf(InconclusiveError);
	await expect(racing).rejects.toThrow("finished without waiting");
});

test("two waiting sessions of one call do not stand in for another call", async () => {
	const pool = await testPool(seats);
	const update = () =>
		pool.query("UPDATE workspaces SET seats = 0 WHERE id = 1");
	// Open connections, so that both updates wait before the next call starts.
	await Promise.all([1, 2, 3].map(() => pool.query("SELECT pg_sleep(0.1)")));
	const racing = race<unknown>(pool, {
		hold: (client) =>
			client.query("SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE"),
		calls: [
			() => Promise.all([update(), update()]),
			() => pool.query("SELECT pg_sleep(1)"),
		],
		timeoutMs: 300,
	});
	await expect(racing).rejects.toThrow("1 of 2 calls waited");
});

test("a pool too small for every call is inconclusive and names the size it needs", async () => {
	const pool = await testPool(seats, { max: 2 });
	const update = () =>
		pool.query("UPDATE workspaces SET seats = 0 WHERE id = 1");
	const racing = race(pool, {
		hold: (client) =>
			client.query("SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE"),
		calls: [update, update],
		// Far more than the test may take, because there is nothing to wait for.
		timeoutMs: 120_000,
	});
	await expect(racing).rejects.toThrow(
		"The pool has 2 connections, and this race needs at least 3: one for `hold` and one for each call.",
	);
});

test("a busy pool is not too small when the other call uses its own", async () => {
	const pool = await testPool(seats, { max: 2 });
	const { Pool: PgPool } = await import("pg");
	const app = new PgPool({ ...pool.options, max: 1 });
	const take = "UPDATE workspaces SET seats = seats + 1 WHERE id = 1";
	try {
		await race(pool, {
			hold: (client) =>
				client.query(
					"SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE",
				),
			calls: [
				() => app.query(take),
				() => {
					void pool.query("SELECT pg_sleep(0.3)");
					return pool.query(take);
				},
			],
		});
		const { rows } = await pool.query("SELECT seats FROM workspaces");
		expect(rows).toEqual([{ seats: 3 }]);
	} finally {
		await app.end();
	}
});

test("a call that fails after the release rejects with its own error", async () => {
	const pool = await testPool(
		`${seats} ALTER TABLE workspaces ADD CHECK (seats >= 0)`,
	);
	const take = () =>
		pool.query("UPDATE workspaces SET seats = seats - 1 WHERE id = 1");
	await expect(
		race(pool, {
			hold: (client) =>
				client.query(
					"SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE",
				),
			calls: [take, take],
		}),
	).rejects.toMatchObject({ code: "23514" });
});

test("a failing `hold` rejects and returns its connection to the pool", async () => {
	const pool = await testPool(seats, { max: 1 });
	await expect(
		race(pool, {
			hold: (client) => client.query("SELECT missing"),
			calls: [async () => {}, async () => {}],
		}),
	).rejects.toMatchObject({ code: "42703" });
	expect((await pool.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
});
