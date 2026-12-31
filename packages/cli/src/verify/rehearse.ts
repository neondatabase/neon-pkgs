import { randomBytes } from "node:crypto";
import {
	InconclusiveError,
	type Migration,
	type MigrationReport,
	MigrationStatementError,
	readSchema,
	rehearseMigration,
} from "@neon/verify";
import pg from "pg";
import { log } from "../log.js";
import { stripLeadingCommentsAndWS } from "../psql/core/common.js";
import type { CommonProps } from "../types.js";
import type { ResolvedBranchRef } from "../utils/enrichers.js";
import { resolveConnectionUri } from "../utils/inspect_db.js";
import {
	type AppliedMigration,
	assertJournal,
	type MigrationSource,
	pendingMigrations,
	readApplied,
	readMigrations,
	recordMigrations,
	type SourceMigration,
} from "./migrations.js";
import {
	missingMigrations,
	removedFromCheckout,
	removedReason,
	unknownWarning,
	withoutOtherJournals,
} from "./missing_migrations.js";
import { skippedProjectChecks } from "./project_checks.js";
import { untilAborted, withChildBranch } from "./rehearsal_branch.js";
import { breakingReason, type Check } from "./report.js";
import { skippedMigrations, skippedReason } from "./skipped_migrations.js";

export type RehearseProps = CommonProps & {
	projectId: string;
	migrations?: string;
	databaseName?: string;
	roleName?: string;
	"--"?: string[];
};

type Limits = {
	maxBlockedMs: number;
	/** Names of the migrations that may break the deployed version. */
	acceptBreaking: readonly string[];
};

/** The migrated child of the linked branch, for the checks that follow. */
export type MigratedBranch = {
	branchId: string;
	/** The database and role that the migrations ran with, under a password of its own. */
	connection: URL;
	/** What the password was. A child starts with the passwords of its parent. */
	inheritedPassword: string;
};

/**
 * One check per pending migration, measured on a temporary child of `parent`. With `next`, the
 * checks it returns for the migrated child follow.
 */
export const rehearsePendingMigrations = async (
	props: RehearseProps,
	parent: ResolvedBranchRef,
	limits: Limits,
	next?: (branch: MigratedBranch, signal: AbortSignal) => Promise<Check[]>,
): Promise<Check[]> => {
	const source = await readMigrations(
		process.cwd(),
		props.migrations,
		next !== undefined,
	);
	assertNamed(source.migrations, limits.acceptBreaking);
	if (source.migrations.length === 0 && !next) return [];
	return withChildBranch(props, parent, async (branchId, signal) => {
		const { connectionUri } = await untilAborted(
			signal,
			resolveConnectionUri({
				...props,
				branch: branchId,
				// A pooled connection can move between Postgres sessions, which hides the locks.
				pooled: false,
				ssl: "verify-full",
			}),
		);
		const pool = new pg.Pool({ connectionString: connectionUri, max: 2 });
		// Deleting the branch ends idle connections, which would otherwise crash the process.
		pool.on("error", () => {});
		const migrate = async () => {
			await assertConnectedTo(pool, branchId);
			const recorded = await postgresSaid(readApplied(pool, source));
			assertJournal(source, recorded);
			const pending = pendingMigrations(source, recorded);
			const removed = checkMissing(source, recorded, pending);
			if (removed) return { checks: removed, skipped: "was removed" };
			const skipped = checkSkipped(
				source,
				recorded,
				pending,
				props.projectId,
				parent,
			);
			if (skipped) return { checks: skipped, skipped: "was skipped" };
			const result = await rehearse(pool, source, pending, limits);
			if (!next || !result.applied) {
				return { checks: result.checks, skipped: "was not applied" };
			}
			await postgresSaid(recordMigrations(pool, source, pending));
			const connection = new URL(connectionUri);
			const inheritedPassword = decodeURIComponent(connection.password);
			connection.password = await postgresSaid(changePassword(pool));
			return {
				checks: result.checks,
				migrated: { branchId, connection, inheritedPassword },
			};
		};
		try {
			const { checks, migrated, skipped } = await untilAborted(
				signal,
				migrate(),
			);
			if (!next) return checks;
			return [
				...checks,
				...(migrated
					? await next(migrated, signal)
					: skippedProjectChecks(
							props["--"],
							`not run, because a migration ${skipped}`,
						)),
			];
		} finally {
			void pool.end();
		}
	});
};

/** Fails when this checkout removed a migration that the branch has applied, and otherwise warns. */
const checkMissing = (
	{ dir, migrations }: MigrationSource,
	applied: readonly AppliedMigration[],
	pending: readonly SourceMigration[],
): Check[] | undefined => {
	const missing = missingMigrations({ migrations, pending }, applied);
	const unexplained =
		missing.length === 0 ? missing : withoutOtherJournals(dir, missing);
	if (unexplained.length === 0) return undefined;
	const cwd = process.cwd();
	const removed = removedFromCheckout(dir, unexplained, pending);
	const unknown = unexplained.filter(
		({ createdAt }) => !removed?.names.has(createdAt),
	);
	if (unknown.length > 0) log.warning(unknownWarning(cwd, dir, unknown));
	if (removed === undefined) return undefined;
	return [
		{
			name: "removed migration",
			status: "fail",
			reason: removedReason(cwd, dir, removed),
		},
		...notMeasured(pending, "a migration before it was removed"),
	];
};

/** Fails when the folder has a migration that Drizzle will never apply to the branch. */
const checkSkipped = (
	source: MigrationSource,
	applied: readonly AppliedMigration[],
	pending: readonly SourceMigration[],
	projectId: string,
	branch: ResolvedBranchRef,
): Check[] | undefined => {
	const skipped = skippedMigrations(source.migrations, applied);
	if (skipped.length === 0) return undefined;
	return [
		{
			name: "skipped migration",
			status: "fail",
			reason: skippedReason(
				process.cwd(),
				source,
				{ skipped, pending, applied },
				projectId,
				branch,
			),
		},
		...notMeasured(pending, "a migration before it was skipped"),
	];
};

const notMeasured = (
	pending: readonly SourceMigration[],
	because: string,
): Check[] =>
	pending.map(({ name }) => ({
		name,
		status: "inconclusive",
		reason: `not measured, because ${because}`,
	}));

const changePassword = async (pool: pg.Pool): Promise<string> => {
	const password = randomBytes(24).toString("hex");
	await pool.query(`ALTER ROLE CURRENT_USER PASSWORD '${password}'`);
	return password;
};

/** One that is no longer pending passes, so the same command works after the migration ran. */
const assertNamed = (
	migrations: readonly Migration[],
	accepted: readonly string[],
): void => {
	const names = migrations.map(({ name }) => name);
	const unknown = accepted.filter((name) => !names.includes(name));
	if (unknown.length === 0) return;
	// Error telemetry sends the text of an error, so the names stay out of it.
	log.info("Not a migration of this project: %s", unknown.join(", "));
	throw new Error(
		"--accept-breaking needs the name of a migration as `verify --migration` prints it.",
	);
};

/** Error telemetry drops what follows "Postgres said:", which can name hosts, roles, and tables. */
const postgresSaid = <T>(work: Promise<T>): Promise<T> =>
	work.catch((error: unknown) => {
		throw new Error(
			`Can't read the temporary branch. Postgres said: ${error instanceof Error ? error.message : String(error)}`,
		);
	});

const assertConnectedTo = async (
	pool: pg.Pool,
	branchId: string,
): Promise<void> => {
	const { rows } = await postgresSaid(
		pool.query<{ branch: string | null }>(
			"SELECT current_setting('neon.branch_id', true) AS branch",
		),
	);
	const connected = rows[0]?.branch;
	if (connected !== branchId) {
		throw new Error(
			`Connected to branch ${connected ?? "unknown"} instead of ${branchId}. No migration was applied.`,
		);
	}
};

const SHARED_TRANSACTION =
	"Drizzle applies the pending migrations in one transaction, so a lock is held until the last one finishes.";

const rehearse = async (
	pool: pg.Pool,
	source: MigrationSource,
	pending: readonly Migration[],
	limits: Limits,
): Promise<{
	checks: Check[];
	applied: boolean;
	migrated?: MigratedBranch;
}> => {
	if (pending.length === 0) return { checks: [], applied: true };
	const deployed = await postgresSaid(readSchema(pool));
	const batches = source.oneTransaction
		? [pending]
		: pending.map((migration) => [migration]);
	const checks: Check[] = [];
	for (const migrations of batches) {
		try {
			const reports = await rehearseMigration(pool, {
				migrations,
				transaction:
					!source.oneTransaction && runsConcurrently(migrations)
						? "none"
						: "all",
				deployed,
			});
			checks.push(
				...reports.map((report) =>
					checkOf(report, limits, migrations.length > 1),
				),
			);
		} catch (error) {
			const rest = unmeasured(pending.slice(checks.length), error);
			return { checks: [...checks, ...rest], applied: false };
		}
	}
	return { checks, applied: true };
};

const CONCURRENT_INDEX =
	/^(?:create\s+(?:unique\s+)?index|drop\s+index|reindex\s+(?:\([^)]*\)\s*)?\w+)\s+concurrently\b/i;

/** Postgres refuses these statements inside a transaction, so tools run their file without one. */
export const runsConcurrently = (migrations: readonly Migration[]): boolean =>
	migrations.some(({ statements }) =>
		statements.some((sql) =>
			CONCURRENT_INDEX.test(stripLeadingCommentsAndWS(sql)),
		),
	);

const checkOf = (
	{ name, blocked, breaking }: MigrationReport,
	{ maxBlockedMs, acceptBreaking }: Limits,
	sharedTransaction: boolean,
): Check => {
	const blocksTooLong = blocked.some(({ ms }) => ms > maxBlockedMs);
	const breaks = breaking.length > 0;
	const accepted = breaks && acceptBreaking.includes(name);
	const reasons = [
		...(blocksTooLong && sharedTransaction ? [SHARED_TRANSACTION] : []),
		...(breaks && !accepted ? [breakingReason(name, breaking)] : []),
	];
	return {
		name,
		status: blocksTooLong || (breaks && !accepted) ? "fail" : "ok",
		...(reasons.length > 0 ? { reason: reasons.join("\n") } : {}),
		blocked: blocked.map(({ table, statement, ms, prolongedBy }) => ({
			table,
			statement,
			blocked_ms: ms,
			...(prolongedBy === undefined ? {} : { prolonged_by: prolongedBy }),
		})),
		breaking,
		...(accepted ? { breaking_accepted: true } : {}),
	};
};

const unmeasured = (
	migrations: readonly Migration[],
	error: unknown,
): Check[] => {
	if (error instanceof MigrationStatementError) {
		return migrations.map(({ name }) =>
			name === error.migration
				? {
						name,
						status: "fail",
						reason: `${causeMessage(error)}\n${error.statement}`,
					}
				: {
						name,
						status: "inconclusive",
						reason: `not measured, because ${error.migration} failed`,
					},
		);
	}
	if (error instanceof InconclusiveError) {
		return migrations.map(({ name }) => ({
			name,
			status: "inconclusive",
			reason: error.message,
		}));
	}
	throw error;
};

const causeMessage = (error: MigrationStatementError): string =>
	"cause" in error && error.cause instanceof Error
		? error.cause.message
		: error.message;
