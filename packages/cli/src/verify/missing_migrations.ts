import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { quoteFlagValue } from "../utils/cli_name.js";
import { git, gitRepoRoot } from "../utils/git.js";
import type { AppliedMigration, SourceMigration } from "./migrations.js";

const JOURNAL = "meta/_journal.json";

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
	/** The names by time. */
	names: Map<number, string>;
	/** A commit whose folder has them. */
	commit: string;
};

/**
 * Those of `missing` that this checkout had and removed. Undefined when its history doesn't show
 * that: somebody else can have applied them, a shallow clone can't tell, and what a new migration
 * replaced in the same change was squashed.
 */
export const removedFromCheckout = (
	dir: string,
	missing: readonly AppliedMigration[],
): Removed | undefined => {
	const inCommit = (commit: string) =>
		namesByTime(git(["show", `${commit}:./${JOURNAL}`], dir));
	const inFolder = () => namesByTime(read(join(dir, JOURNAL)));
	for (const { createdAt } of [...missing].sort(
		(a, b) => b.createdAt - a.createdAt,
	)) {
		const [change] = (
			git(
				[
					"log",
					"--format=%h",
					// Without it, git leaves out the side of a merge that the merge didn't keep.
					"--full-history",
					`-S${createdAt}`,
					"--",
					JOURNAL,
				],
				dir,
			) ?? ""
		).split("\n");
		if (!change) continue;
		const [removal] = [
			// Not committed yet, removed by that commit, or added by it and removed in a merge.
			{ commit: "HEAD", after: inFolder },
			{ commit: `${change}^`, after: () => inCommit(change) },
			{ commit: change, after: () => inCommit("HEAD") },
		].filter(({ commit }) => inCommit(commit).has(createdAt));
		if (removal === undefined) continue;
		const before = inCommit(removal.commit);
		if ([...removal.after().keys()].some((time) => !before.has(time))) {
			continue;
		}
		return {
			names: new Map(
				missing.flatMap((row) => {
					const name = before.get(row.createdAt);
					return name === undefined ? [] : [[row.createdAt, name]];
				}),
			),
			commit:
				git(["rev-parse", "--short", removal.commit], dir) ??
				removal.commit,
		};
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
			: git(
					[
						"ls-files",
						"-z",
						"--cached",
						"--others",
						"--exclude-standard",
						"--",
						`*${JOURNAL}`,
					],
					root,
				);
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
	const tags = [...names.values()];
	const [was, it] = tags.length === 1 ? ["was", "it"] : ["were", "them"];
	// The command below overwrites those with the same name.
	const others = pending.filter(({ name }) => !tags.includes(name));
	return [
		`The branch has applied ${tags.join(", ")}, which ${was} removed from ${folder}. Restore ${it}:`,
		...(git(["status", "--porcelain", "--", "."], dir)
			? [
					`Commit or stash your changes in ${folder} first, because this overwrites them.`,
				]
			: []),
		`git checkout ${commit} -- ${quoteFlagValue(folder)}`,
		...(others.length === 0
			? []
			: [
					`Then delete the files of ${others.map(({ name }) => name).join(", ")}, generated without ${it}, and generate again.`,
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
