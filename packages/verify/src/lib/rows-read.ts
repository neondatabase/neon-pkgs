import type { Pool, PoolClient } from "pg";
import { checkOut } from "./check-out.js";
import { InconclusiveError } from "./inconclusive-error.js";

export interface RowsReadOptions {
	/** The query to measure. `EXPLAIN ANALYZE` runs it, so a write is executed too. */
	query: { text: string; values?: unknown[] };
	/** Row counts to measure at, in increasing order. */
	sizes: readonly number[];
	/** Inserts rows number `first` to `last`, both included. */
	seed: (client: PoolClient, first: number, last: number) => Promise<unknown>;
}

export interface RowsReadResult {
	size: number;
	/** 8 kB buffers the query touched, whether they came from cache or disk. */
	buffers: number;
}

/**
 * Seeds a table to each of `sizes` and returns how many buffers `query` touches at each one.
 * Everything runs in one transaction that is rolled back.
 *
 * @throws {InconclusiveError} when `seed` inserts too few rows, or Postgres reports no
 *   buffers for the query.
 */
export async function rowsRead(
	pool: Pool,
	{ query, sizes, seed }: RowsReadOptions,
): Promise<RowsReadResult[]> {
	const increasing = sizes.every(
		(size, i) => Number.isSafeInteger(size) && size > (sizes[i - 1] ?? 0),
	);
	if (sizes.length < 2 || !increasing) {
		throw new TypeError(
			"rowsRead needs at least two sizes: positive whole numbers in increasing order",
		);
	}

	const { client, release } = await checkOut(pool);
	let rolledBack = false;
	try {
		await client.query("BEGIN");
		const results: RowsReadResult[] = [];
		let seeded = 0;
		for (const size of sizes) {
			await seed(client, seeded + 1, size);
			seeded = size;
			await analyzeSeededTables(client, size);
			results.push({
				size,
				buffers: await touchedBuffers(client, query),
			});
		}
		return results;
	} finally {
		try {
			await client.query("ROLLBACK");
			rolledBack = true;
		} finally {
			release({ reusable: rolledBack });
		}
	}
}

/** Without fresh statistics the planner still plans for the previous size. */
async function analyzeSeededTables(
	client: PoolClient,
	size: number,
): Promise<void> {
	const { rows: tables } = await client.query<{
		name: string;
		inserted: number;
	}>(`
		SELECT format('%I.%I', schemaname, relname) AS name, n_tup_ins::float8 AS inserted
		FROM pg_stat_xact_user_tables WHERE n_tup_ins > 0
	`);
	const inserted = tables.reduce((sum, table) => sum + table.inserted, 0);
	if (inserted < size) {
		throw new InconclusiveError(
			`\`seed\` inserted ${inserted} rows by size ${size}, so the table did not grow as asked. Insert every row from \`first\` to \`last\`.`,
		);
	}
	await client.query(`ANALYZE ${tables.map(({ name }) => name).join(", ")}`);
}

async function touchedBuffers(
	client: PoolClient,
	{ text, values }: RowsReadOptions["query"],
): Promise<number> {
	const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
		`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${text}`,
		values,
	);
	const plan = planOf(rows[0]?.["QUERY PLAN"]);
	// The counters of the root node include every node below it.
	const counters = ["Shared", "Local"].flatMap((kind) => [
		plan?.[`${kind} Hit Blocks`],
		plan?.[`${kind} Read Blocks`],
	]);
	let buffers = 0;
	for (const counter of counters) {
		if (typeof counter !== "number") {
			throw new InconclusiveError(
				"Postgres did not report buffer counts for the query.",
			);
		}
		buffers += counter;
	}
	if (buffers === 0) {
		throw new InconclusiveError(
			"The query touched no buffers, so it read no table or index.",
		);
	}
	return buffers;
}

function planOf(explain: unknown): Record<string, unknown> | undefined {
	const root: unknown = Array.isArray(explain) ? explain[0] : undefined;
	if (typeof root !== "object" || root === null || !("Plan" in root)) return;
	const { Plan: plan } = root;
	if (typeof plan !== "object" || plan === null) return;
	return Object.fromEntries(Object.entries(plan));
}
