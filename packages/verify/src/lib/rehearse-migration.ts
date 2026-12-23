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
	/** The current stretch of holding it is not in `lock` yet. */
	since: number;
}

/** Follows the write-blocking table locks that one Postgres session holds. */
class LockSampler {
	/** By table OID. Locks stay here across statements until their transaction ends. */
	readonly #held = new Map<string, HeldLock>();

	constructor(
		readonly observer: PoolClient,
		readonly pid: number,
		readonly tables: ReadonlyMap<string, string>,
	) {}

	/**
	 * Runs `run`, adds the time that each lock was held meanwhile, and returns every lock that
	 * `run` took. Time between two calls does not count, because it is spent here
	 * and not in the migration.
	 */
	async during(
		migration: string,
		statement: string,
		run: () => Promise<unknown>,
	): Promise<TakenLock[]> {
		const taken: TakenLock[] = [];
		const addTime = ({ lock, since }: HeldLock, until: number) => {
			const ms = until - since;
			if (taken.includes(lock)) lock.ms += ms;
			else lock.later.push({ migration, statement, ms });
		};
		const start = performance.now();
		for (const held of this.#held.values()) held.since = start;

		let end: number | undefined;
		const running = run().finally(() => {
			end = performance.now();
		});
		const settled = running.then(
			() => {},
			() => {},
		);
		let problem: InconclusiveError | undefined;
		let previous = start;
		for (let last = false; !last && !problem; ) {
			last = end !== undefined;
			const at = performance.now();
			if (at - previous > MAX_SAMPLE_GAP_MS) {
				problem = new InconclusiveError(
					`The locks went unobserved for ${Math.round(at - previous)} ms. Run the rehearsal closer to the database.`,
				);
				break;
			}
			let observed: Set<string>;
			try {
				observed = await this.#sample();
			} catch (cause) {
				problem = new InconclusiveError("Could not read pg_locks.", {
					cause,
				});
				break;
			}
			// A lock counts from the last sample without it to the first one after its release, so
			// it is not reported shorter than it was.
			const seenUntil = end ?? performance.now();
			for (const [oid, held] of this.#held) {
				if (observed.has(oid)) continue;
				addTime(held, seenUntil);
				this.#held.delete(oid);
			}
			for (const oid of observed) {
				const table = this.tables.get(oid);
				if (table === undefined || this.#held.has(oid)) continue;
				const lock = { statement, table, ms: 0, later: [] };
				this.#held.set(oid, { lock, since: previous });
				taken.push(lock);
			}
			previous = at;
			if (!last) await Promise.race([settled, delay(SAMPLE_INTERVAL_MS)]);
		}
		await running;
		if (problem) throw problem;
		for (const held of this.#held.values()) {
			addTime(held, end ?? held.since);
		}
		return taken;
	}

	async #sample(): Promise<Set<string>> {
		const { rows } = await this.observer.query<{ oid: string }>(
			`SELECT relation::text AS oid FROM pg_locks
			WHERE pid = $1 AND granted AND locktype = 'relation' AND mode = ANY($2)
				AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
			[this.pid, WRITE_BLOCKING_MODES],
		);
		return new Set(rows.map(({ oid }) => oid));
	}
}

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
