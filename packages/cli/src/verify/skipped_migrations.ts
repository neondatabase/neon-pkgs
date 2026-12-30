import { getCliName } from "../utils/cli_name.js";
import type { ResolvedBranchRef } from "../utils/enrichers.js";
import {
	type AppliedMigration,
	type MigrationSource,
	qualified,
	type SourceMigration,
} from "./migrations.js";
import { folderName, partsOf } from "./missing_migrations.js";

/**
 * What the folder has and the branch never applied, although it applied a newer one, such as after
 * merging an older Git branch. Only what came after the oldest migration that both have: a baseline
 * records one migration for all those whose changes the database already had.
 */
export const skippedMigrations = (
	migrations: readonly SourceMigration[],
	applied: readonly AppliedMigration[],
): SourceMigration[] => {
	const times = new Set(applied.map(({ createdAt }) => createdAt));
	const ownTimes = new Set(migrations.map(({ createdAt }) => createdAt));
	// The same file with another time, such as after a rebase.
	const moved = new Set(
		applied
			.filter(({ createdAt }) => !ownTimes.has(createdAt))
			.map(({ hash }) => hash),
	);
	const isApplied = ({ createdAt = 0, hash = "" }: SourceMigration) =>
		times.has(createdAt) || moved.has(hash);
	const oldest = Math.min(
		...migrations.filter(isApplied).map(({ createdAt = 0 }) => createdAt),
	);
	const last = Math.max(...times);
	return migrations.filter(
		(migration) =>
			!isApplied(migration) &&
			(migration.createdAt ?? 0) > oldest &&
			(migration.createdAt ?? 0) < last,
	);
};

export const skippedReason = (
	cwd: string,
	{ dir, migrations, appliedTable }: MigrationSource,
	skipped: readonly SourceMigration[],
	applied: readonly AppliedMigration[],
	branch: ResolvedBranchRef,
): string => {
	const names = skipped.map(({ name }) => name).join(", ");
	const [are, it] = skipped.length === 1 ? ["is", "it"] : ["are", "them"];
	const last = Math.max(...applied.map(({ createdAt }) => createdAt));
	const newest = migrations.find(({ createdAt }) => createdAt === last);
	const because = newest ? `${newest.name}, which` : "one that";
	const rows = skipped.map(
		({ hash, createdAt }) => `('${hash}', ${createdAt})`,
	);
	const generated = generateAgain(migrations, skipped);
	const canReset = !branch.isDefault && branch.parentId !== undefined;
	return [
		`${names} ${are} in ${folderName(cwd, dir)}, but the branch never applied ${it}. Drizzle skips ${it}, because the branch has applied ${because} is newer.`,
		...(canReset
			? [
					`If the parent of ${branch.branchName} has applied ${it}, ${branch.branchName} is behind. Reset it, which discards the data and schema changes of ${branch.branchName}:`,
					// The ID, because another project can have a branch with this name.
					`${getCliName()} branches reset ${branch.branchId} --parent`,
				]
			: []),
		`${canReset ? "Otherwise, to" : "To"} apply ${it}, ${generated}`,
		...(appliedTable
			? [
					`If the database already has ${skipped.length === 1 ? "its" : "their"} changes, record ${it} instead:`,
					`INSERT INTO ${qualified(appliedTable)} (hash, created_at) VALUES ${rows.join(", ")};`,
				]
			: []),
	].join("\n");
};

/** Two migrations with one number have one snapshot file. The next one is generated from it. */
const generateAgain = (
	migrations: readonly SourceMigration[],
	skipped: readonly SourceMigration[],
): string => {
	const numberOf = ({ name }: SourceMigration) => name.split("_")[0];
	const shared = skipped.flatMap((migration) => {
		const other = migrations.find(
			(one) =>
				!skipped.includes(one) && numberOf(one) === numberOf(migration),
		);
		return other === undefined
			? []
			: `Keep meta/${numberOf(migration)}_snapshot.json in the version of ${other.name}.`;
	});
	const [its, it] = skipped.length === 1 ? ["its", "it"] : ["their", "them"];
	const parts =
		shared.length === skipped.length
			? `${its} .sql ${skipped.length === 1 ? "file" : "files"} and ${its} ${skipped.length === 1 ? "entry" : "entries"} in meta/_journal.json`
			: partsOf(skipped);
	return [
		`delete ${parts}, and generate ${it} again.`,
		...shared,
		"Save a copy of SQL that you wrote yourself.",
	].join(" ");
};
