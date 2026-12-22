import {
	InconclusiveError,
	type Migration,
	type MigrationReport,
	MigrationStatementError,
	rehearseMigration,
} from "@neon/verify";
import pg from "pg";
import { stripLeadingCommentsAndWS } from "../psql/core/common.js";
import type { CommonProps } from "../types.js";
import type { ResolvedBranchRef } from "../utils/enrichers.js";
import { resolveConnectionUri } from "../utils/inspect_db.js";
import {
	type MigrationSource,
	pendingMigrations,
	readMigrations,
} from "./migrations.js";
import { withChildBranch } from "./rehearsal_branch.js";
import type { Check } from "./report.js";

export type RehearseProps = CommonProps & {
	projectId: string;
	migrations?: string;
	databaseName?: string;
	roleName?: string;
};

/** One check per pending migration, measured on a temporary child of `parent`. */
export const rehearsePendingMigrations = async (
	props: RehearseProps,
	parent: ResolvedBranchRef,
	maxBlockedMs: number,
): Promise<Check[]> => {
	const source = await readMigrations(process.cwd(), props.migrations);
	if (source.migrations.length === 0) return [];
	return withChildBranch(props, parent, async (branchId) => {
		const { connectionUri } = await resolveConnectionUri({
			...props,
			branch: branchId,
			// A pooled connection can move between Postgres sessions, which hides the locks.
			pooled: false,
			ssl: "verify-full",
		});
		const pool = new pg.Pool({ connectionString: connectionUri, max: 2 });
		// Deleting the branch ends idle connections, which would otherwise crash the process.
		pool.on("error", () => {});
		try {
			await assertConnectedTo(pool, branchId);
			const pending = await postgresSaid(pendingMigrations(pool, source));
			return await rehearse(pool, source, pending, maxBlockedMs);
		} finally {
			void pool.end();
		}
	});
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
	maxBlockedMs: number,
): Promise<Check[]> => {
	if (pending.length === 0) return [];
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
			});
			checks.push(
				...reports.map((report) =>
					checkOf(report, maxBlockedMs, migrations.length > 1),
				),
			);
		} catch (error) {
			return [
				...checks,
				...unmeasured(pending.slice(checks.length), error),
			];
		}
	}
	return checks;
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
	{ name, blocked }: MigrationReport,
	maxBlockedMs: number,
	sharedTransaction: boolean,
): Check => {
	const failed = blocked.some(({ ms }) => ms > maxBlockedMs);
	return {
		name,
		status: failed ? "fail" : "ok",
		...(failed && sharedTransaction ? { reason: SHARED_TRANSACTION } : {}),
		blocked: blocked.map(({ table, statement, ms, prolongedBy }) => ({
			table,
			statement,
			blocked_ms: ms,
			...(prolongedBy === undefined ? {} : { prolonged_by: prolongedBy }),
		})),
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
