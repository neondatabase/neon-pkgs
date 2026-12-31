import { commandLine } from "../utils/cli_name.js";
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
	const unapplied = withoutApplied(migrations, applied);
	const timeOf = ({ createdAt = 0 }: SourceMigration) => createdAt;
	const oldest = Math.min(
		...migrations.filter((one) => !unapplied.includes(one)).map(timeOf),
	);
	const last = Math.max(...applied.map(({ createdAt }) => createdAt));
	return unapplied.filter(
		(one) => timeOf(one) > oldest && timeOf(one) < last,
	);
};

/** Each row stands for one migration, which can have another time or content since. */
const withoutApplied = (
	migrations: readonly SourceMigration[],
	applied: readonly AppliedMigration[],
): SourceMigration[] => {
	const rows = [...applied];
	const isSame = [
		(one: SourceMigration, row: AppliedMigration) =>
			one.createdAt === row.createdAt && one.hash === row.hash,
		// Another time, such as after a rebase.
		(one: SourceMigration, row: AppliedMigration) => one.hash === row.hash,
		// Another content, such as line endings.
		(one: SourceMigration, row: AppliedMigration) =>
			one.createdAt === row.createdAt,
	];
	return isSame.reduce<SourceMigration[]>(
		(left, matches) =>
			left.filter((one) => {
				const index = rows.findIndex((row) => matches(one, row));
				if (index !== -1) rows.splice(index, 1);
				return index === -1;
			}),
		[...migrations],
	);
};

export const skippedReason = (
	cwd: string,
	{ dir, migrations, appliedTable }: MigrationSource,
	{
		skipped,
		pending,
		applied,
	}: {
		skipped: readonly SourceMigration[];
		pending: readonly SourceMigration[];
		applied: readonly AppliedMigration[];
	},
	projectId: string,
	branch: ResolvedBranchRef,
): string => {
	const names = namesOf(skipped);
	const [are, it, its] =
		skipped.length === 1 ? ["is", "it", "its"] : ["are", "them", "their"];
	const last = Math.max(...applied.map(({ createdAt }) => createdAt));
	const newest = migrations.find(({ createdAt }) => createdAt === last);
	const because = newest ? `${newest.name}, which` : "one that";
	const rows = skipped.map(
		({ hash, createdAt }) => `('${hash}', ${createdAt})`,
	);
	const canReset = !branch.isDefault && branch.parentId !== undefined;
	return [
		`${names} ${are} in ${folderName(cwd, dir)}, but the branch never applied ${it}. Drizzle skips ${it}, because the branch has applied ${because} is newer.`,
		...(canReset
			? [
					`If the parent of ${branch.branchName} has applied ${it}, ${branch.branchName} is behind. Reset it, which discards the data and schema changes of ${branch.branchName}:`,
					commandLine(`branches reset ${branch.branchId} --parent`, [
						["--project-id", projectId],
					]),
				]
			: []),
		`${canReset ? "Otherwise, to" : "To"} apply ${it}, ${generateAgain(migrations, skipped, pending)}`,
		...(appliedTable
			? [
					`If the database already has ${its} changes, record ${it} instead:`,
					`INSERT INTO ${qualified(appliedTable)} (hash, created_at) VALUES ${rows.join(", ")};`,
				]
			: []),
	].join("\n");
};

const namesOf = (migrations: readonly SourceMigration[]): string =>
	migrations.map(({ name }) => name).join(", ");

/**
 * drizzle-kit compares the schema with the newest snapshot. That has to be the one of the last
 * applied migration, so the pending ones go too: their snapshots can have the skipped changes.
 */
const generateAgain = (
	migrations: readonly SourceMigration[],
	skipped: readonly SourceMigration[],
	pending: readonly SourceMigration[],
): string => {
	const removed = [...skipped, ...pending];
	const numberOf = ({ name }: SourceMigration) => name.split("_")[0];
	const snapshots = new Map(removed.map((one) => [numberOf(one), one]));
	// Two migrations with one number have one snapshot file.
	const kept = migrations.filter(
		(one) => !removed.includes(one) && snapshots.has(numberOf(one)),
	);
	const one = removed.length === 1;
	const parts =
		kept.length === snapshots.size
			? `${one ? "its .sql file and its entry" : "their .sql files and their entries"} in meta/_journal.json`
			: partsOf(removed);
	return [
		pending.length === 0
			? `delete ${parts}, and generate ${one ? "it" : "them"} again.`
			: `delete ${skipped.length === 1 ? "it" : "them"} and the pending ${namesOf(pending)}: ${parts}. Then generate your changes again.`,
		...kept.map(
			(migration) =>
				`Keep meta/${numberOf(migration)}_snapshot.json in the version of ${migration.name}.`,
		),
		"Save a copy of SQL that you wrote yourself.",
	].join(" ");
};
