import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { Pool, type PoolConfig } from "pg";
import { onTestFinished } from "vitest";

/** Set by test/postgres.ts. A variable, because `bun test` has no `inject`. */
export const connectionString = process.env.TEST_POSTGRES_URL ?? "";
// pg would connect to the server in PGHOST instead.
if (!connectionString) throw new Error("TEST_POSTGRES_URL is not set.");

/**
 * A pool on a database of its own, so tests can run in parallel. `roundTripMs` puts a network
 * of that latency in front of it.
 */
export async function testPool(
	setup: string,
	{ roundTripMs, ...options }: PoolConfig & { roundTripMs?: number } = {},
) {
	const database = `test_${randomUUID().replaceAll("-", "")}`;
	const admin = new Pool({ connectionString, max: 1 });
	await admin.query(`CREATE DATABASE ${database}`);
	await admin.end();
	const url = new URL(connectionString);
	url.pathname = database;
	const near = url.href;
	if (roundTripMs !== undefined) url.port = await slowPort(url, roundTripMs);
	const pool = new Pool({ connectionString: url.href, ...options });
	// The server is deleted after the run. Dropping the database here would need FORCE, which
	// kills connections that `end` is still closing.
	onTestFinished(() => pool.end());
	// On a connection of its own, so the pool under test starts cold.
	const loader = new Pool({ connectionString: near, max: 1 });
	await loader.query(setup);
	await loader.end();
	return pool;
}

/** A port that forwards to the server and holds everything back for half of `roundTripMs`. */
async function slowPort({ hostname, port }: URL, roundTripMs: number) {
	const forward = (from: Socket, to: Socket) => {
		const later = (send: () => void) => setTimeout(send, roundTripMs / 2);
		from.on("data", (data) => later(() => to.write(data)));
		from.on("close", () => later(() => to.destroy()));
		from.on("error", () => {});
	};
	const proxy = createServer((client) => {
		const server = connect(Number(port), hostname);
		forward(client, server);
		forward(server, client);
	});
	onTestFinished(() => void proxy.close());
	await once(proxy.listen(0, "127.0.0.1"), "listening");
	const address = proxy.address();
	if (typeof address !== "object" || !address) throw new Error("No port");
	return String(address.port);
}
