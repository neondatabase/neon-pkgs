import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Migration } from "@neon/verify";
import { escapeIdentifier, type Pool } from "pg";
import { log } from "../log.js";
import { splitStatements } from "../psql/scanner/sql.js";

const DRIZZLE_CONFIG = "drizzle.config.ts";

/** `createdAt` and `hash` are what Drizzle records of a migration. */
export type SourceMigration = Migration & { createdAt?: number; hash?: string };

/** A row of Drizzle's table. */
export type AppliedMigration = { createdAt: number; hash: string };

export type MigrationSource = {
	migrations: SourceMigration[];
	/** Drizzle applies every pending migration in one transaction. Other tools use one per file. */
	oneTransaction: boolean;
	/** The table Drizzle records applied migrations in. Without one, every file is pending. */
	appliedTable?: { schema: string; table: string };
	dir: string;
	lacksJournal?: true;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/** `dir` is `--migrations`. With `optional`, a project without migrations has an empty list. */
export const readMigrations = async (
	cwd: string,
	dir: string | undefined,
	optional = false,
): Promise<MigrationSource> => {
	if (dir !== undefined) {
		const path = resolve(cwd, dir);
		return existsSync(journalPath(path))
			? readDrizzleMigrations(path, await configuredTable(cwd, path))
			: readSqlFiles(path);
	}
	if (!existsSync(join(cwd, DRIZZLE_CONFIG))) {
		if (optional) {
			log.info(
				"No %s in this directory, so no migrations were checked. To check them, pass --migrations <dir> with the pending .sql files.",
				DRIZZLE_CONFIG,
			);
			return { dir: cwd, migrations: [], oneTransaction: true };
		}
		throw new Error(
			`No ${DRIZZLE_CONFIG} in this directory. Pass --migrations <dir> with the pending .sql files.`,
		);
	}
	const config = await loadDrizzleConfig(cwd);
	const path = outputDir(cwd, config);
	const table = isRecord(config.migrations) ? config.migrations : {};
	if (existsSync(journalPath(path)))
		return readDrizzleMigrations(path, table);
	if (!optional || hasSqlFile(path)) throw withoutMigrations();
	return {
		dir: path,
		migrations: [],
		oneTransaction: true,
		appliedTable: appliedTableOf(table),
		lacksJournal: true,
	};
};

const hasSqlFile = (dir: string): boolean =>
	existsSync(dir) &&
	readdirSync(dir, { recursive: true }).some((name) =>
		String(name).endsWith(".sql"),
	);

const withoutMigrations = (): Error =>
	new Error(
		`${DRIZZLE_CONFIG} names a directory without meta/_journal.json, so its migrations can't be checked. Generate them with drizzle-kit, or pass --migrations <dir>.`,
	);

/** A project that uses `drizzle-kit push` has no migrations. One that applied some has lost them. */
export const assertJournal = (
	{ lacksJournal }: MigrationSource,
	applied: readonly AppliedMigration[],
): void => {
	if (!lacksJournal) return;
	if (applied.length > 0) throw withoutMigrations();
	log.info(
		"%s names a directory without migrations, so none were checked.",
		DRIZZLE_CONFIG,
	);
};

const appliedTableOf = ({ schema, table }: Record<string, unknown>) => ({
	schema: typeof schema === "string" ? schema : "drizzle",
	table: typeof table === "string" ? table : "__drizzle_migrations",
});

/** The cause can hold paths and values of the project, so only stderr gets it, not telemetry. */
const explained = (message: string, cause: unknown): Error => {
	log.info("%s", cause instanceof Error ? cause.message : String(cause));
	return new Error(message);
};

const outputDir = (cwd: string, { out }: Record<string, unknown>): string =>
	resolve(cwd, typeof out === "string" ? out : "drizzle");

/** `--migrations` can name the directory drizzle.config.ts already describes. */
const configuredTable = async (
	cwd: string,
	dir: string,
): Promise<Record<string, unknown>> => {
	if (!existsSync(join(cwd, DRIZZLE_CONFIG))) return {};
	const config = await loadDrizzleConfig(cwd);
	return outputDir(cwd, config) === dir && isRecord(config.migrations)
		? config.migrations
		: {};
};

const loadDrizzleConfig = async (
	cwd: string,
): Promise<Record<string, unknown>> => {
	const { createJiti } = await import("jiti");
	const path = join(cwd, DRIZZLE_CONFIG);
	let config: unknown;
	try {
		config = await createJiti(pathToFileURL(path).href, {
			moduleCache: false,
		}).import(path, { default: true });
	} catch (error) {
		throw explained(`Can't load ${DRIZZLE_CONFIG}.`, error);
	}
	if (!isRecord(config)) {
		throw new Error(`${DRIZZLE_CONFIG} does not export a config object.`);
	}
	return config;
};

const journalPath = (dir: string): string => join(dir, "meta", "_journal.json");

const readDrizzleMigrations = (
	dir: string,
	table: Record<string, unknown>,
): MigrationSource => {
	let journal: unknown;
	try {
		journal = JSON.parse(readFileSync(journalPath(dir), "utf8"));
	} catch (error) {
		throw explained("Can't read meta/_journal.json.", error);
	}
	if (!isRecord(journal) || !Array.isArray(journal.entries)) {
		throw new Error('meta/_journal.json has no "entries" list.');
	}
	return {
		dir,
		migrations: journal.entries.map((entry: unknown) => {
			if (
				!isRecord(entry) ||
				typeof entry.tag !== "string" ||
				typeof entry.when !== "number"
			) {
				throw new Error(
					'meta/_journal.json has an entry without a "tag" and "when".',
				);
			}
			const sql = readSql(join(dir, `${entry.tag}.sql`));
			return {
				name: entry.tag,
				createdAt: entry.when,
				hash: createHash("sha256").update(sql).digest("hex"),
				statements: sql
					.split("--> statement-breakpoint")
					.map((statement) => statement.trim())
					.filter((statement) => statement !== ""),
			};
		}),
		oneTransaction: true,
		appliedTable: appliedTableOf(table),
	};
};

const readSql = (path: string): string => {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		throw explained("Can't read a migration file.", error);
	}
};

const readSqlFiles = (path: string): MigrationSource => {
	let files: string[];
	try {
		files = readdirSync(path)
			.filter((name) => name.endsWith(".sql"))
			.sort();
	} catch (error) {
		throw explained("Can't read the --migrations directory.", error);
	}
	if (files.length === 0) {
		throw new Error("No .sql files in the --migrations directory.");
	}
	return {
		dir: path,
		migrations: files.map((name) => ({
			name: name.slice(0, -".sql".length),
			statements: splitStatements(readSql(join(path, name)))
				.map((statement) => statement.trim())
				.filter((statement) => statement !== ""),
		})),
		oneTransaction: false,
	};
};

export const readApplied = async (
	pool: Pool,
	{ appliedTable }: MigrationSource,
): Promise<AppliedMigration[]> => {
	if (appliedTable === undefined) return [];
	const name = qualified(appliedTable);
	const { rows: found } = await pool.query<{ exists: boolean }>(
		"SELECT to_regclass($1) IS NOT NULL AS exists",
		[name],
	);
	if (!found[0]?.exists) return [];
	const { rows } = await pool.query<{ created_at: string; hash: string }>(
		`SELECT created_at::text, hash FROM ${name} WHERE created_at IS NOT NULL`,
	);
	return rows.map(({ created_at, hash }) => ({
		createdAt: Number(created_at),
		hash,
	}));
};

/** Drizzle applies the entries newer than the last one it recorded. */
export const pendingMigrations = (
	{ migrations }: MigrationSource,
	applied: readonly AppliedMigration[],
): SourceMigration[] => {
	if (applied.length === 0) return migrations;
	const last = Math.max(...applied.map(({ createdAt }) => createdAt));
	return migrations.filter(({ createdAt = 0 }) => createdAt > last);
};

export const qualified = ({
	schema,
	table,
}: {
	schema: string;
	table: string;
}): string => `${escapeIdentifier(schema)}.${escapeIdentifier(table)}`;

/** Records them as Drizzle does, so that a test setup that migrates does not apply them again. */
export const recordMigrations = async (
	pool: Pool,
	{ appliedTable }: MigrationSource,
	applied: readonly SourceMigration[],
): Promise<void> => {
	if (appliedTable === undefined || applied.length === 0) return;
	const table = qualified(appliedTable);
	await pool.query(
		`CREATE SCHEMA IF NOT EXISTS ${escapeIdentifier(appliedTable.schema)}`,
	);
	await pool.query(
		`CREATE TABLE IF NOT EXISTS ${table} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
	);
	for (const { hash, createdAt } of applied) {
		await pool.query(
			`INSERT INTO ${table} (hash, created_at) VALUES ($1, $2)`,
			[hash, createdAt],
		);
	}
};
