import {
	InconclusiveError,
	type Migration,
	type MigrationReport,
	MigrationStatementError,
	rehearseMigration,
} from "@neon/verify";
import pg from "pg";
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
			return await rehearse(pool, source, maxBlockedMs);
		} finally {
			void pool.end();
		}
	});
};

const assertConnectedTo = async (
	pool: pg.Pool,
	branchId: string,
): Promise<void> => {
	const { rows } = await pool.query<{ branch: string | null }>(
		"SELECT current_setting('neon.branch_id', true) AS branch",
	);
	const connected = rows[0]?.branch;
	if (connected !== branchId) {
		throw new Error(
			`Connected to branch ${connected ?? "unknown"} instead of ${branchId}. No migration was applied.`,
		);
	}
};

const SHARED_TRANSACTION =
	"Drizzle applies the pending migrations in one transaction, so this lock was held until the last one finished.";

const rehearse = async (
	pool: pg.Pool,
	source: MigrationSource,
	maxBlockedMs: number,
): Promise<Check[]> => {
	const pending = await pendingMigrations(pool, source);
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

const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const CONCURRENT_INDEX =
	/^(?:create\s+(?:unique\s+)?index|drop\s+index|reindex\s+(?:\([^)]*\)\s*)?\w+)\s+concurrently\b/i;

/** Postgres refuses these statements inside a transaction, so tools run their file without one. */
export const runsConcurrently = (migrations: readonly Migration[]): boolean =>
	migrations.some(({ statements }) =>
		statements.some((sql) =>
			CONCURRENT_INDEX.test(sql.replace(LEADING_COMMENTS, "")),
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
		blocked: blocked.map(({ table, statement, ms }) => ({
			table,
			statement,
			blocked_ms: ms,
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
