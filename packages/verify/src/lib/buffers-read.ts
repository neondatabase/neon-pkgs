import type { Pool, PoolClient } from "pg";
import { checkOut } from "./check-out.js";
import { InconclusiveError } from "./inconclusive-error.js";

export interface BuffersReadOptions {
	/** The query to measure. `EXPLAIN ANALYZE` runs it, so a write is executed too. */
	query: { text: string; values?: unknown[] };
	/** Row counts to measure at, in increasing order. */
	sizes: readonly number[];
	/** Inserts rows number `first` to `last`, both included. */
	seed: (client: PoolClient, first: number, last: number) => Promise<unknown>;
}

export interface BuffersReadResult {
	size: number;
	/** 8 kB buffers the query touched, whether they came from cache or disk. */
	buffers: number;
}

/**
 * Seeds a table to each of `sizes` and returns how many buffers `query` touches at each one.
 * Everything runs in one transaction that is rolled back.
 *
 * @throws {InconclusiveError} when the tables that the query reads did not grow, or Postgres
 *   reports no buffers for it.
 */
export async function buffersRead(
	pool: Pool,
	{ query, sizes, seed }: BuffersReadOptions,
): Promise<BuffersReadResult[]> {
	const increasing = sizes.every(
		(size, i) => Number.isSafeInteger(size) && size > (sizes[i - 1] ?? 0),
	);
	if (sizes.length < 2 || !increasing) {
		throw new TypeError(
			"buffersRead needs at least two sizes: positive whole numbers in increasing order",
		);
	}

	const { client, release } = await checkOut(pool);
	let rolledBack = false;
	try {
		await client.query("BEGIN");
		const results: BuffersReadResult[] = [];
		let seeded = 0;
		for (const size of sizes) {
			// Postgres keeps counting for the session, so a rolled-back run can still be in there.
			const before = await addedRows(client);
			await seed(client, seeded + 1, size);
			const requested = size - seeded;
			seeded = size;
			const after = await addedRows(client);
			// Without fresh statistics the planner still plans for the previous size.
			if (after.size > 0) {
				await client.query(`ANALYZE ${[...after.keys()].join(", ")}`);
			}
			const { buffers, tables } = await explain(client, query);
			const rows = tables.reduce(
				(sum, table) =>
					sum + (after.get(table) ?? 0) - (before.get(table) ?? 0),
				0,
			);
			if (rows < requested) {
				throw new InconclusiveError(
					`For size ${size}, \`seed\` added ${rows} of ${requested} rows to the tables that the query reads (${tables.join(", ") || "none"}). Insert every row from \`first\` to \`last\`.`,
				);
			}
			results.push({ size, buffers });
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

/** The table that a partition belongs to, or the table itself. */
const ROOT_TABLE = "coalesce(pg_partition_root(relid), relid)::regclass::text";

/** The rows that this session added in its open transaction, by table. */
async function addedRows(client: PoolClient): Promise<Map<string, number>> {
	const { rows } = await client.query<{ name: string; added: number }>(`
		SELECT ${ROOT_TABLE} AS name, sum(n_tup_ins - n_tup_del)::float8 AS added
		FROM pg_stat_xact_user_tables WHERE n_tup_ins > 0 GROUP BY 1
	`);
	return new Map(rows.map(({ name, added }) => [name, added]));
}

type PlanNode = Record<string, unknown>;

async function explain(
	client: PoolClient,
	{ text, values }: BuffersReadOptions["query"],
): Promise<{ buffers: number; tables: string[] }> {
	const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
		`EXPLAIN (ANALYZE, BUFFERS, VERBOSE, TIMING OFF, FORMAT JSON) ${text}`,
		values,
	);
	const output = rows[0]?.["QUERY PLAN"];
	const root: unknown = Array.isArray(output) ? output[0] : undefined;
	const plan = isRecord(root) ? root.Plan : undefined;
	if (!isRecord(plan)) {
		throw new InconclusiveError("Postgres returned no plan for the query.");
	}

	let buffers = 0;
	// The counters of the root node include every node below it.
	for (const counter of [
		"Shared Hit",
		"Shared Read",
		"Local Hit",
		"Local Read",
	]) {
		const blocks = plan[`${counter} Blocks`];
		if (typeof blocks !== "number") {
			throw new InconclusiveError(
				"Postgres did not report buffer counts for the query.",
			);
		}
		buffers += blocks;
	}
	if (buffers === 0) {
		throw new InconclusiveError(
			"The query touched no buffers, so it read no table or index.",
		);
	}

	const names = [...nodesOf(plan)].flatMap((node) =>
		typeof node["Relation Name"] === "string"
			? [[node.Schema, node["Relation Name"]]]
			: [],
	);
	const { rows: tables } = await client.query<{ name: string }>(
		`SELECT DISTINCT ${ROOT_TABLE} AS name FROM (
			SELECT format('%I.%I', t->>0, t->>1)::regclass AS relid FROM json_array_elements($1::json) AS t
		) AS scanned`,
		[JSON.stringify(names)],
	);
	return { buffers, tables: tables.map(({ name }) => name) };
}

function* nodesOf(node: PlanNode): Generator<PlanNode> {
	yield node;
	const { Plans: children } = node;
	if (!Array.isArray(children)) return;
	for (const child of children) if (isRecord(child)) yield* nodesOf(child);
}

const isRecord = (value: unknown): value is PlanNode =>
	typeof value === "object" && value !== null;
