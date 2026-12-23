import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import {
	type BreakingChange,
	breakingChanges,
	readSchema,
	type Schema,
} from "./breaking-changes.js";
import { checkOut } from "./check-out.js";
import { InconclusiveError } from "./inconclusive-error.js";

export interface Migration {
	name: string;
	/** The SQL statements in order. */
	statements: readonly string[];
}

export interface RehearseMigrationOptions {
	/** The pending migrations in the order they run. */
	migrations: readonly Migration[];
	/**
	 * What your migration tool wraps in a transaction: `"all"` migrations together (default,
	 * and what Drizzle does), `"each"` migration, or `"none"`. A lock lasts until its
	 * transaction ends, so this decides how long writes are blocked.
	 */
	transaction?: "all" | "each" | "none";
	/**
	 * The schema that `breaking` compares with, from `readSchema`. Default: the one before the
	 * first migration. Pass it when you rehearse the pending migrations in several calls.
	 */
	deployed?: Schema;
}

export interface BlockedWrites {
	/** The statement that took the lock. */
	statement: string;
	table: string;
	/** How long the lock was held, up to the end of its transaction. */
	ms: number;
	/**
	 * The slowest statement that ran later in the transaction, while the lock was held. Only
	 * there when the later statements together took longer than `statement` itself.
	 */
	prolongedBy?: { migration: string; statement: string; ms: number };
}

export interface MigrationReport {
	name: string;
	/** Every existing table whose writes the migration blocked. */
	blocked: BlockedWrites[];
	/** What code written for the `deployed` schema can't use after this migration. */
	breaking: BreakingChange[];
}

/** A migration statement failed. `cause` is the Postgres error. */
export class MigrationStatementError extends Error {
	override readonly name = "MigrationStatementError";
	constructor(
		readonly migration: string,
		readonly statement: string,
		options: { cause: unknown },
	) {
		const { cause } = options;
		const detail = cause instanceof Error ? cause.message : String(cause);
		super(`Migration ${migration} failed: ${detail}`, options);
	}
}

/**
 * Applies `migrations` to the database behind `pool` and reports how long each statement
 * held a table lock that blocks writes, and what the code that is deployed can't use any more.
 * The migrations are committed, so use a disposable copy of the database that holds realistic
 * data, over a direct connection.
 *
 * @throws {MigrationStatementError} when a statement fails.
 * @throws {InconclusiveError} when the locks could not be observed throughout, or the
 * schema could not be read.
 */
export async function rehearseMigration(
	pool: Pool,
	{
		migrations,
		transaction = "all",
		deployed: given,
	}: RehearseMigrationOptions,
): Promise<MigrationReport[]> {
	if ((pool.options.max ?? 10) < 2) {
		throw new TypeError(
			"rehearseMigration needs a pool with at least two connections",
		);
	}
	const { client: observer, release: releaseObserver } = await checkOut(pool);
	const { client: session, release: releaseSession } = await checkOut(
		pool,
	).catch((error: unknown) => {
		releaseObserver({ reusable: true });
		throw error;
	});

	let finished = false;
	try {
		const pid = await backendPid(session);
		const locks = new LockSampler(
			observer,
			pid,
			await tableNames(observer),
		);
		const reports: {
			name: string;
			locks: TakenLock[];
			breaking: Map<string, BreakingChange>;
		}[] = [];
		// On the session, which sees what it has not committed yet.
		const before = await schemaOf(session);
		const deployed = given ?? before;
		let broken = breakingChanges(deployed, before);
		const run: Run = async (name, statement) => {
			const taken = await locks.during(name, statement, () =>
				session.query(statement).catch((cause: unknown) => {
					throw new MigrationStatementError(name, statement, {
						cause,
					});
				}),
			);
			if ((await backendPid(session)) !== pid) {
				throw new InconclusiveError(
					"The migration moved between Postgres sessions, so its locks could not be followed. Use a direct connection instead of a pooled one.",
				);
			}
			return taken;
		};

		for (const [i, { name, statements }] of migrations.entries()) {
			const isFirst = transaction === "each" || i === 0;
			const isLast =
				transaction === "each" || i === migrations.length - 1;
			const report: (typeof reports)[number] = {
				name,
				locks: [],
				breaking: new Map(),
			};
			reports.push(report);
			if (transaction !== "none" && isFirst) await session.query("BEGIN");
			const compare = async () => {
				const nowBroken = breakingChanges(
					deployed,
					await schemaOf(session),
				);
				for (const [key, change] of nowBroken) {
					if (broken.has(key)) continue;
					if (transaction === "all") {
						for (const { breaking } of reports)
							breaking.delete(key);
					}
					report.breaking.set(key, change);
				}
				broken = nowBroken;
			};
			for (const statement of statements) {
				if (transaction === "none") {
					report.locks.push(
						...(await runAlone(session, name, statement, run)),
					);
					await compare();
				} else {
					report.locks.push(...(await run(name, statement)));
				}
			}
			if (transaction !== "none") await compare();
			if (transaction !== "none" && isLast) await run(name, COMMIT);
		}
		finished = true;
		return reports.map(({ name, locks, breaking }) => ({
			name,
			blocked: locks.map(toBlockedWrites),
			breaking: [...breaking]
				// Nobody sees what a later migration of the same transaction undoes.
				.filter(([key]) => transaction !== "all" || broken.has(key))
				.map(([, change]) => change),
		}));
	} finally {
		releaseSession({ reusable: finished });
		releaseObserver({ reusable: finished });
	}
}

type Run = (name: string, statement: string) => Promise<TakenLock[]>;

/**
 * Runs a statement that commits by itself. Inside a transaction of its own it holds its locks
 * just as long, and they stay visible until the `COMMIT`, so even a brief one is seen.
 */
async function runAlone(
	session: PoolClient,
	name: string,
	statement: string,
	run: Run,
): Promise<TakenLock[]> {
	if (CAN_COMMIT.test(statement)) return run(name, statement);
	await session.query("BEGIN");
	try {
		const taken = await run(name, statement);
		await run(name, COMMIT);
		return taken;
	} catch (error) {
		await session.query("ROLLBACK");
		if (!(error instanceof MigrationStatementError)) throw error;
		const { cause } = error;
		if (!isRecord(cause) || cause.code !== ACTIVE_TRANSACTION) throw error;
		return run(name, statement);
	}
}

const COMMIT = "COMMIT";

/** A procedure or an anonymous block can commit, which fails inside a transaction. */
const CAN_COMMIT = /^(?:\s|--.*\n|\/\*[\s\S]*?\*\/)*(?:call|do)\b/i;

/** Postgres refuses `CREATE INDEX CONCURRENTLY` and the like with this before it runs them. */
const ACTIVE_TRANSACTION = "25001";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/** Row exclusive, the lock every write takes, conflicts with these modes. */
const WRITE_BLOCKING_MODES = [
	"ShareLock",
	"ShareRowExclusiveLock",
	"ExclusiveLock",
	"AccessExclusiveLock",
];
const SAMPLE_INTERVAL_MS = 10;
/** A lock can come and go unseen between two samples, so they must stay close together. */
const MAX_SAMPLE_GAP_MS = 1000;

interface TakenLock {
	statement: string;
	table: string;
	/** How long the statement that took it held it. */
	ms: number;
	/** Every statement that ran while it was held after that. */
	later: { migration: string; statement: string; ms: number }[];
}

function toBlockedWrites({
	statement,
	table,
	ms,
	later,
}: TakenLock): BlockedWrites {
	const total = later.reduce((sum, { ms }) => sum + ms, ms);
	const blocked = { statement, table, ms: Math.round(total) };
	const statements = later.filter(({ statement }) => statement !== COMMIT);
	const [slowest] = [...statements].sort((a, b) => b.ms - a.ms);
	if (!slowest || statements.reduce((sum, { ms }) => sum + ms, 0) <= ms)
		return blocked;
	return {
		...blocked,
		prolongedBy: { ...slowest, ms: Math.round(slowest.ms) },
	};
}

interface HeldLock {
	lock: TakenLock;
	/** From the last sample without it. Nothing when an earlier statement took it. */
	since?: number;
	/** To the first sample after its release. Nothing while it is held. */
	until?: number;
}

/** Times are those of the server's clock, in milliseconds. */
interface Sample {
	at: number;
	/** When the session received its latest statement. */
	started: number;
	/** When it finished that statement, and nothing while it runs. */
	finished: number | null;
	/** The tables it holds a write-blocking lock on, by OID. */
	locked: string[];
}

/** Follows the write-blocking table locks that one Postgres session holds. */
class LockSampler {
	/** By table OID. Locks stay here across statements until their transaction ends. */
	readonly #held = new Map<string, TakenLock>();

	constructor(
		readonly observer: PoolClient,
		readonly pid: number,
		readonly tables: ReadonlyMap<string, string>,
	) {}

	/**
	 * Runs `run`, adds the time that each lock was held meanwhile, and returns every lock that
	 * `run` took. Only the time the server spent on the statement counts, so neither the
	 * network nor the work between two statements makes a lock look longer.
	 */
	async during(
		migration: string,
		statement: string,
		run: () => Promise<unknown>,
	): Promise<TakenLock[]> {
		const locks = new Map<string, HeldLock>(
			[...this.#held].map(([oid, lock]) => [oid, { lock }]),
		);
		const released: HeldLock[] = [];
		const taken: TakenLock[] = [];

		let settled = false;
		const running = run().finally(() => {
			settled = true;
		});
		const done = running.then(
			() => {},
			() => {},
		);
		let problem: InconclusiveError | undefined;
		let first: Sample | undefined;
		let previous: Sample | undefined;
		for (let last = false; !last && !problem; ) {
			last = settled;
			let sample: Sample;
			try {
				sample = await this.#sample();
			} catch (cause) {
				problem = new InconclusiveError("Could not read pg_locks.", {
					cause,
				});
				break;
			}
			first ??= sample;
			problem = unobserved(previous?.at ?? sample.at, sample.at);
			if (problem) break;
			// A lock counts from the last sample without it to the first one after its release, so
			// it is not reported shorter than it was.
			const locked = new Set(sample.locked);
			for (const [oid, held] of locks) {
				if (locked.has(oid)) continue;
				released.push({ ...held, until: sample.at });
				locks.delete(oid);
			}
			for (const oid of locked) {
				const table = this.tables.get(oid);
				if (table === undefined || locks.has(oid)) continue;
				const lock = { statement, table, ms: 0, later: [] };
				locks.set(oid, { lock, since: previous?.at });
				taken.push(lock);
			}
			previous = sample;
			if (!last) await Promise.race([done, delay(SAMPLE_INTERVAL_MS)]);
		}
		await running;
		if (problem) throw problem;
		// The last sample started after the statement finished, and nothing has run since.
		const { started, finished } = previous ?? {};
		if (started === undefined || typeof finished !== "number") {
			throw new InconclusiveError(
				"Postgres did not report how long a statement ran. Check that `track_activities` is on.",
			);
		}
		const late = first && unobserved(started, first.at);
		if (late) throw late;
		for (const { lock, since, until } of [...released, ...locks.values()]) {
			const from = Math.max(started, since ?? started);
			const ms = Math.max(
				0,
				Math.min(finished, until ?? finished) - from,
			);
			if (taken.includes(lock)) lock.ms += ms;
			else lock.later.push({ migration, statement, ms });
		}
		this.#held.clear();
		for (const [oid, { lock }] of locks) this.#held.set(oid, lock);
		return taken;
	}

	async #sample(): Promise<Sample> {
		const { rows } = await this.observer.query<Sample>(
			`SELECT
				extract(epoch FROM statement_timestamp())::float8 * 1000 AS at,
				extract(epoch FROM query_start)::float8 * 1000 AS started,
				CASE WHEN state <> 'active'
					THEN extract(epoch FROM state_change)::float8 * 1000 END AS finished,
				ARRAY(
					SELECT relation::text FROM pg_locks
					WHERE pid = $1 AND granted AND locktype = 'relation' AND mode = ANY($2)
						AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
				) AS locked
			FROM pg_stat_activity WHERE pid = $1`,
			[this.pid, WRITE_BLOCKING_MODES],
		);
		const [sample] = rows;
		if (!sample) throw new Error("The session of the migration ended.");
		return sample;
	}
}

const unobserved = (from: number, to: number): InconclusiveError | undefined =>
	to - from > MAX_SAMPLE_GAP_MS
		? new InconclusiveError(
				`The locks went unobserved for ${Math.round(to - from)} ms. Run the rehearsal closer to the database.`,
			)
		: undefined;

const schemaOf = (session: PoolClient): Promise<Schema> =>
	readSchema(session).catch((cause: unknown) => {
		throw new InconclusiveError("Could not read the schema.", { cause });
	});

async function backendPid(client: PoolClient): Promise<number> {
	const { rows } = await client.query<{ pid: number }>(
		"SELECT pg_backend_pid() AS pid",
	);
	const [row] = rows;
	if (!row)
		throw new InconclusiveError("Postgres did not report a session ID.");
	return row.pid;
}

/** Tables that exist before the migration. Nothing writes yet to one it creates. */
async function tableNames(client: PoolClient): Promise<Map<string, string>> {
	const { rows } = await client.query<{ oid: string; name: string }>(`
		SELECT oid::text, oid::regclass::text AS name FROM pg_class
		WHERE relkind IN ('r', 'p')
			AND relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
	`);
	return new Map(rows.map(({ oid, name }) => [oid, name]));
}
