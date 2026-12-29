import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { quoteFlagValue } from "../utils/cli_name.js";
import { git, gitRepoRoot } from "../utils/git.js";
import type { AppliedMigration, SourceMigration } from "./migrations.js";

/**
 * What the branch has applied and the folder lacks, such as after a `git revert`. Only what came
 * after the newest migration that both have: older ones were squashed or replaced, and the branch
 * has moved on from them.
 */
export const missingMigrations = (
	{
		migrations,
		pending,
	}: {
		migrations: readonly SourceMigration[];
		pending: readonly SourceMigration[];
	},
	applied: readonly AppliedMigration[],
): AppliedMigration[] => {
	const times = new Set(migrations.map(({ createdAt }) => createdAt));
	// The same file with another time, such as after a rebase. Drizzle runs a pending one again.
	const hashes = new Set(
		migrations
			.filter((migration) => !pending.includes(migration))
			.map(({ hash }) => hash),
	);
	const isInFolder = ({ createdAt, hash }: AppliedMigration) =>
		times.has(createdAt) || hashes.has(hash);
	const shared = applied.filter(isInFolder);
	// The table belongs to another folder, or every migration was squashed into a new one.
	if (shared.length === 0) return [];
	const newest = Math.max(...shared.map(({ createdAt }) => createdAt));
	return applied.filter((row) => row.createdAt > newest && !isInFolder(row));
};

export type Removed = {
	names: string[];
	/** A commit whose folder has all of them. */
	commit: string;
};

/**
 * The migrations as the history of this checkout has them. Undefined when it never had one of
 * them: somebody else can have applied it, and a shallow clone can't tell.
 */
export const removedFromCheckout = (
	dir: string,
	missing: readonly AppliedMigration[],
): Removed | undefined => {
	const newest = missing.reduce((a, b) =>
		b.createdAt > a.createdAt ? b : a,
	);
	const [change] = (
		git(
			[
				"log",
				"--format=%h",
				// Without it, git leaves out the side of a merge that the merge didn't keep.
				"--full-history",
				`-S${newest.createdAt}`,
				"--",
				"meta/_journal.json",
			],
			dir,
		) ?? ""
	).split("\n");
	if (!change) return undefined;
	// Not committed yet, removed by that commit, or added by it and removed in a merge.
	for (const commit of ["HEAD", `${change}^`, change]) {
		const names = namesByTime(
			git(["show", `${commit}:./meta/_journal.json`], dir),
		);
		const found = missing.flatMap(
			({ createdAt }) => names.get(createdAt) ?? [],
		);
		if (found.length === missing.length) {
			const hash = git(["rev-parse", "--short", commit], dir);
			return { names: found, commit: hash ?? commit };
		}
	}
	return undefined;
};

/** Without those that another journal of the repository has, whose app uses the same table. */
export const withoutOtherJournals = (
	dir: string,
	missing: readonly AppliedMigration[],
): AppliedMigration[] => {
	const root = gitRepoRoot(dir);
	const files =
		root === undefined
			? undefined
			: git(["ls-files", "-z", "--", "*meta/_journal.json"], root);
	if (root === undefined || !files) return [...missing];
	const times = new Set(
		files
			.split("\0")
			.filter((file) => file !== "")
			.flatMap((file) => [...namesByTime(read(join(root, file))).keys()]),
	);
	return missing.filter(({ createdAt }) => !times.has(createdAt));
};

const read = (path: string): string | undefined => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		// Git still lists a file that was deleted and not committed.
		return undefined;
	}
};

const namesByTime = (journal: string | undefined): Map<number, string> => {
	try {
		const { entries }: { entries: { when: number; tag: string }[] } =
			JSON.parse(journal ?? '{ "entries": [] }');
		return new Map(entries.map(({ when, tag }) => [when, tag]));
	} catch {
		// Another tool's file with this name, or one with merge conflicts.
		return new Map();
	}
};

export const removedReason = (
	cwd: string,
	dir: string,
	{ names, commit }: Removed,
	pending: readonly SourceMigration[],
): string => {
	const folder = relative(cwd, dir) || ".";
	const [was, it] = names.length === 1 ? ["was", "it"] : ["were", "them"];
	return [
		`The branch has applied ${names.join(", ")}, which ${was} removed from ${folder}. Restore ${it}:`,
		`git checkout ${commit} -- ${quoteFlagValue(folder)}`,
		...(pending.length === 0
			? []
			: [
					`Then delete the files of ${pending.map(({ name }) => name).join(", ")}, generated without ${it}, and generate again.`,
				]),
		"To roll back a deploy, revert the code and keep the migrations.",
	].join("\n");
};

export const unknownWarning = (
	cwd: string,
	dir: string,
	missing: readonly AppliedMigration[],
): string => {
	const folder = relative(cwd, dir) || ".";
	const times = missing
		.map(({ createdAt }) =>
			new Date(createdAt).toISOString().slice(0, 16).replace("T", " "),
		)
		.join(", ");
	return `The branch has applied ${missing.length === 1 ? "a migration that isn't" : `${missing.length} migrations that aren't`} in ${folder}, generated at ${times} UTC. If somebody else deployed it, pull their changes. If it was removed here, restore its .sql file, its snapshot and its entry in meta/_journal.json.`;
};
