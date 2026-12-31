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
	const timeOf = ({ createdAt = 0 }: { createdAt?: number }) => createdAt;
	const last = Math.max(...applied.map(timeOf));
	// Drizzle applies the newer ones, so no row stands for one of them.
	const older = migrations.filter((one) => timeOf(one) <= last);
	const unapplied = withoutApplied(older, applied);
	const oldest = Math.min(
		...older.filter((one) => !unapplied.includes(one)).map(timeOf),
	);
	return unapplied.filter((one) => timeOf(one) > oldest);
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
					`Only if the schema of ${branch.branchName} already has ${its} changes, record ${it} instead. Otherwise they are never applied:`,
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
	const numbers = new Set(removed.map(numberOf));
	// Two migrations with one number have one snapshot file.
	const kept = migrations.filter(
		(one) => !removed.includes(one) && numbers.has(numberOf(one)),
	);
	const one = removed.length === 1;
	const parts =
		kept.length === numbers.size
			? `${one ? "its .sql file and its entry" : "their .sql files and their entries"} in meta/_journal.json`
			: partsOf(removed);
	const it = skipped.length === 1 ? "it" : "them";
	return [
		`first copy any SQL that you added to ${one ? "its file" : "their files"} by hand.`,
		pending.length === 0
			? `Delete ${parts}.`
			: `Delete ${it} and the pending ${namesOf(pending)}: ${parts}.`,
		...kept.map(
			(migration) =>
				`meta/${numberOf(migration)}_snapshot.json must be the one generated with ${migration.name}. If a merge kept the other one, restore it from the commit that added ${migration.name}.`,
		),
		`Then generate ${pending.length === 0 ? it : "your changes"} again with drizzle-kit.`,
	].join(" ");
};
