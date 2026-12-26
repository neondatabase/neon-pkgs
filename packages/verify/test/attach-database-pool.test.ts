// Here and not in `@neon/functions`, because this package starts a Postgres.
import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, expect, inject, test, vi } from "vitest";
import { attachDatabasePool } from "../../functions/src/index.js";

const connectionString = inject("postgresUrl");
const onUnexpectedError = vi.fn<(err: Error) => void>();
let admin: Pool;
let pool: Pool;

beforeEach(() => {
	onUnexpectedError.mockClear();
	admin = new Pool({ connectionString });
	pool = new Pool({ connectionString });
	attachDatabasePool(pool, { onUnexpectedError });
});

afterEach(async () => {
	await Promise.all([pool.end(), admin.end()]);
});

async function drop(client: PoolClient) {
	const { rows } = await client.query("select pg_backend_pid() as pid");
	const ended = new Promise((resolve) => client.once("end", resolve));
	await admin.query("select pg_terminate_backend($1)", [rows[0].pid]);
	await ended;
}

// Vitest fails the run when a client emits an error that nobody handles.
test("reports a client that drops while it is checked out, once", async () => {
	const client = await pool.connect();
	await drop(client);

	expect(onUnexpectedError.mock.calls).toEqual([
		[expect.objectContaining({ code: "57P01" })],
	]);
	await expect(client.query("select 1")).rejects.toThrow("not queryable");
	client.release();
	await expect(pool.query("select 1")).resolves.toBeDefined();
});

test("leaves the error to a listener of the app", async () => {
	const own = vi.fn();
	pool.once("connect", (client) => client.once("error", own));
	const client = await pool.connect();
	await drop(client);
	client.release();

	expect(own).toHaveBeenCalledWith(
		expect.objectContaining({ code: "57P01" }),
	);
	expect(onUnexpectedError).not.toHaveBeenCalled();
});

test("rejects the running query, and reports only what pool.query does not", async () => {
	const suicide = "select pg_terminate_backend(pg_backend_pid())";
	await expect(pool.query(suicide)).rejects.toMatchObject({ code: "57P01" });
	expect(onUnexpectedError).not.toHaveBeenCalled();

	const client = await pool.connect();
	const ended = new Promise((resolve) => client.once("end", resolve));
	await expect(client.query(suicide)).rejects.toMatchObject({
		code: "57P01",
	});
	await ended;
	client.release();
	expect(onUnexpectedError).toHaveBeenCalledTimes(1);
});

test("leaves a closed socket during pool.query to its caller", async () => {
	pool.once("acquire", (client) => {
		const { stream } = Reflect.get(client, "connection");
		setTimeout(() => stream.destroy(), 100);
	});
	await expect(pool.query("select pg_sleep(10)")).rejects.toThrow(
		"Connection terminated unexpectedly",
	);
	expect(onUnexpectedError).not.toHaveBeenCalled();
});

test("stays silent for a client that drops after its release", async () => {
	const client = await pool.connect();
	const listeners = client.listenerCount("error");
	client.release();
	for (let i = 0; i < 5; i++) (await pool.connect()).release();
	const again = await pool.connect();
	expect(again).toBe(client);
	expect(again.listenerCount("error")).toBe(listeners);

	const { rows } = await again.query("select pg_backend_pid() as pid");
	again.release();
	const removed = new Promise((resolve) => pool.once("remove", resolve));
	await admin.query("select pg_terminate_backend($1)", [rows[0].pid]);
	await removed;
	expect(onUnexpectedError).not.toHaveBeenCalled();
});
