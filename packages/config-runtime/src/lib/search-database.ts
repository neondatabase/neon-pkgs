import type { NeonDatabaseSnapshot } from "@neon/config";

/**
 * The database Lakebase Search lives in: the branch's only database, else `neondb`. Unlike the
 * Auth and Data API probe there is no first-database fallback, because `search: false` drops
 * extensions and an arbitrary database is never the target.
 */
export function searchDatabaseName(
	databases: readonly NeonDatabaseSnapshot[],
): string | undefined {
	if (databases.length === 1) return databases[0].name;
	return databases.some((d) => d.name === "neondb") ? "neondb" : undefined;
}
