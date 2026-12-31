import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { checkOut } from "./check-out.js";
import { InconclusiveError } from "./inconclusive-error.js";

export interface RaceOptions<T> {
	/** Takes the locks the calls contend on. Runs in a transaction that is rolled back. */
	hold: (client: PoolClient) => Promise<unknown>;
	/**
	 * The calls to run at the same time. Each must need a lock that `hold` took, and wait for
	 * it on one connection: Postgres does not say which call a waiting session belongs to.
	 */
	calls: readonly (() => Promise<T>)[];
	/** How long to wait for each call to reach the lock. Default 5000. */
	timeoutMs?: number;
}

const STARVED_AFTER_MS = 500;

/**
 * Runs `calls` while `hold` keeps its locks, releases the locks once every call waits on
 * them, and returns what each call returned, in order. Rejects with a call's own error when
 * one fails after the release.
 *
 * @throws {InconclusiveError} when the calls never all wait at the same time.
 */
export async function race<T>(
	pool: Pool,
	{ hold, calls, timeoutMs = 5000 }: RaceOptions<T>,
): Promise<T[]> {
	if (calls.length < 2) throw new TypeError("race needs at least two calls");

	const { client: holder, release } = await checkOut(pool);
	const settled: PromiseSettledResult<T>[] = [];
	const running: Promise<T>[] = [];
	let contended = 0;
	let finishedEarly = false;
	let queued = 0;
	let starvedSince: number | undefined;
	/**
	 * Whether this call waits for a connection that `hold` and the calls before it keep until the
	 * release. Something else can use the pool for a moment, so it has to last.
	 */
	const isStarved = () => {
		if (pool.waitingCount <= queued || pool.options.max > contended + 1) {
			starvedSince = undefined;
			return false;
		}
		starvedSince ??= performance.now();
		return performance.now() - starvedSince >= STARVED_AFTER_MS;
	};
	let starved = false;
	let failure: unknown;
	let released = false;
	try {
		await holder.query("BEGIN");
		await hold(holder);
		let waiting = 0;
		// One at a time, because a session does not say which call opened it: two waiting
		// sessions could belong to the same call.
		for (const call of calls) {
			queued = pool.waitingCount;
			starvedSince = undefined;
			const promise = (async () => call())();
			running.push(promise);
			promise.then(
				(value) => settled.push({ status: "fulfilled", value }),
				(reason) => settled.push({ status: "rejected", reason }),
			);
			const reached = await waitForMore(
				holder,
				waiting,
				timeoutMs,
				() => {
					starved = isStarved();
					return settled.length > 0 || starved;
				},
			);
			finishedEarly = settled.length > 0;
			if (reached === undefined || finishedEarly) break;
			waiting = reached;
			contended++;
		}
	} catch (error) {
		failure = error;
	} finally {
		try {
			await holder.query("ROLLBACK");
			released = true;
		} finally {
			release({ reusable: released });
		}
	}

	const results = await Promise.allSettled(running);
	if (failure !== undefined) throw failure;
	if (contended < calls.length) {
		const rejected = settled.find((result) => result.status === "rejected");
		throw new InconclusiveError(
			finishedEarly
				? "A call finished without waiting on the locks taken by `hold`, so the calls did not race. Lock a row or table that every call needs."
				: starved
					? `The pool has ${pool.options.max} connections, and this race needs at least ${calls.length + 1}: one for \`hold\` and one for each call.`
					: `${contended} of ${calls.length} calls waited on the locks taken by \`hold\` within ${timeoutMs} ms. Lock a row or table that every call needs, and give the pool at least ${calls.length + 1} connections.`,
			rejected ? { cause: rejected.reason } : undefined,
		);
	}
	return results.map((result) => {
		if (result.status === "rejected") throw result.reason;
		return result.value;
	});
}

/**
 * Waits until more than `before` sessions wait on the holder and their number holds still.
 * Returns that number, or nothing after `timeoutMs` or once `stop` says so.
 */
async function waitForMore(
	holder: PoolClient,
	before: number,
	timeoutMs: number,
	stop: () => boolean,
): Promise<number | undefined> {
	const deadline = performance.now() + timeoutMs;
	let last = before;
	do {
		const waiting = await countWaiting(holder);
		if (waiting > before && waiting === last) return waiting;
		last = waiting;
		await delay(20);
	} while (!stop() && performance.now() < deadline);
	return undefined;
}

/** Sessions waiting on the holder, including those queued behind another waiter. */
async function countWaiting(holder: PoolClient): Promise<number> {
	// Inside a transaction, pg_stat_activity otherwise returns its first snapshot forever.
	await holder.query("SELECT pg_stat_clear_snapshot()");
	const { rows } = await holder.query<{ waiting: number }>(`
		WITH RECURSIVE blocked(pid) AS (
			SELECT pg_backend_pid()
			UNION
			SELECT activity.pid
			FROM pg_stat_activity AS activity
			JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
			WHERE activity.datname = current_database()
		)
		SELECT (count(*) - 1)::int AS waiting FROM blocked
	`);
	return rows[0]?.waiting ?? 0;
}
