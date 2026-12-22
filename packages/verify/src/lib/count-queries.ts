import { setTimeout as delay } from "node:timers/promises";
import type { Client, Pool, PoolClient } from "pg";
import { InconclusiveError } from "./inconclusive-error.js";

/**
 * Returns the number of SQL statements that `call` sends through `pool`. `BEGIN` and
 * `COMMIT` count, and so does a statement that fails.
 *
 * @throws {InconclusiveError} when the statements cannot be counted: none went through
 *   `pool`, some were still running when `call` returned, or `pool` was already in use.
 */
export async function countQueries(
	pool: Pool,
	call: () => Promise<unknown>,
): Promise<number> {
	let statements = 0;
	let problem: string | undefined;
	const watched = new Map<
		PoolClient,
		{ busy: () => boolean; recovering: () => boolean; stop: () => void }
	>();
	const watch = (client: PoolClient) => {
		if (watched.has(client)) return;
		if (!isWatchable(client)) {
			problem ??=
				"the pool does not use the JavaScript client of node-postgres";
			return;
		}
		// A query rejects before its connection is ready again or closed.
		let recovering = false;
		let ended = false;
		const complete = () => {
			statements++;
		};
		const fail = () => {
			statements++;
			recovering = true;
		};
		const ready = () => {
			recovering = false;
		};
		const end = () => {
			if (!recovering && !isReady(client)) {
				problem ??= "a connection closed while it ran a query";
			}
			recovering = false;
			ended = true;
		};
		const suspend = () => {
			problem ??= "a cursor read part of a result";
		};
		const { connection } = client;
		connection.on("commandComplete", complete);
		connection.on("errorMessage", fail);
		connection.on("readyForQuery", ready);
		connection.on("end", end);
		connection.on("portalSuspended", suspend);
		watched.set(client, {
			busy: () => !ended && !isReady(client),
			recovering: () => recovering,
			stop: () => {
				connection.off("commandComplete", complete);
				connection.off("errorMessage", fail);
				connection.off("readyForQuery", ready);
				connection.off("end", end);
				connection.off("portalSuspended", suspend);
			},
		});
	};
	// A pool does not wait for `connect` listeners, so SQL they send would count too.
	const connected = () => {
		problem ??=
			"a `connect` listener may have run SQL on a new connection. Run a query on the pool first";
	};
	const inUse = () =>
		pool.waitingCount > 0 ||
		pool.idleCount < pool.totalCount ||
		[...watched.values()].some(({ busy }) => busy());

	if (inUse()) throw inconclusive("the pool was already in use");
	if (pool.listenerCount("connect") > 0) pool.on("connect", connected);
	pool.prependListener("acquire", watch);
	try {
		await call();
		while ([...watched.values()].some(({ recovering }) => recovering())) {
			await delay(1);
		}
		if (inUse()) problem ??= "queries were still running when it returned";
	} finally {
		pool.off("connect", connected);
		pool.off("acquire", watch);
		for (const { stop } of watched.values()) stop();
	}
	if (problem !== undefined) throw inconclusive(problem);
	if (statements === 0) throw inconclusive("none went through this pool");
	return statements;
}

type Watchable = PoolClient & Pick<Client, "connection">;

const isWatchable = (client: PoolClient): client is Watchable =>
	"connection" in client &&
	typeof client.connection === "object" &&
	client.connection !== null &&
	"on" in client.connection;

// node-postgres clears `readyForQuery` while a query on the client runs or is queued.
const isReady = (client: Watchable): boolean =>
	"readyForQuery" in client && client.readyForQuery === true;

const inconclusive = (reason: string) =>
	new InconclusiveError(`Could not count the statements: ${reason}.`);
