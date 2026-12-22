import { randomUUID } from "node:crypto";
import { Pool, type PoolConfig } from "pg";
import { inject, onTestFinished } from "vitest";

/** A pool on a database of its own, so tests can run in parallel. */
export async function testPool(setup: string, options: PoolConfig = {}) {
	const database = `test_${randomUUID().replaceAll("-", "")}`;
	const admin = new Pool({ connectionString: inject("postgresUrl"), max: 1 });
	await admin.query(`CREATE DATABASE ${database}`);
	await admin.end();
	const url = new URL(inject("postgresUrl"));
	url.pathname = database;
	const pool = new Pool({ connectionString: url.href, ...options });
	// The server is deleted after the run. Dropping the database here would need FORCE, which
	// kills connections that `end` is still closing.
	onTestFinished(() => pool.end());
	// On a connection of its own, so the pool under test starts cold.
	const loader = new Pool({ connectionString: url.href, max: 1 });
	await loader.query(setup);
	await loader.end();
	return pool;
}
