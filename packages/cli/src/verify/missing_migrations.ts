import { existsSync, readFileSync } from "node:fs";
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
	/** Their files, when a checkout of these from `commit` restores them and overwrites nothing. */
	files?: string[];
	/** Pending migrations that `commit` doesn't have, generated without them. */
	generatedWithout: string[];
};

/**
 * Those of `missing` that this checkout had and removed. Undefined when its history doesn't show
 * that: somebody else can have applied them, a shallow clone can't tell, and they were squashed
 * when the same change added or rewrote another migration.
 */
export const removedFromCheckout = (
	dir: string,
	missing: readonly AppliedMigration[],
	pending: readonly SourceMigration[] = [],
): Removed | undefined => {
	const newestFirst = [...missing].sort((a, b) => b.createdAt - a.createdAt);
	for (const { createdAt } of newestFirst) {
		const commit = lastCommitWith(dir, createdAt);
		if (commit === undefined) continue;
		const before = namesInCommit(dir, commit);
		const folder = namesByTime(read(join(dir, JOURNAL)));
		const names = new Map(
			missing.flatMap((row) => {
				const name = before.get(row.createdAt);
				return name === undefined ? [] : [[row.createdAt, name]];
			}),
		);
		const files = [...names.values()].flatMap((name) => [
			`${name}.sql`,
			`meta/${name.split("_")[0]}_snapshot.json`,
		]);
		// The commit's journal replaces the one in the folder, so it can't differ in anything else.
		const isExact =
			before.size === folder.size + names.size &&
			[...folder].every(([time, name]) => before.get(time) === name) &&
			!files.some((file) => existsSync(join(dir, file)));
		return {
			names,
			commit: git(["rev-parse", "--short", commit], dir) ?? commit,
			generatedWithout: pending
				.filter(({ createdAt = 0 }) => !before.has(createdAt))
				.map(({ name }) => name),
			...(isExact ? { files: [...files, JOURNAL] } : {}),
		};
	}
	return undefined;
};

/** Undefined also when the change that removed it squashed it. */
const lastCommitWith = (dir: string, time: number): string | undefined => {
	const log = git(
		[
			"log",
			"--format=%h",
			// Without it, git leaves out the side of a merge that the merge didn't keep.
			"--full-history",
			`-S${time}`,
			"--",
			JOURNAL,
		],
		dir,
	);
	const change = log?.split("\n")[0];
	if (!change) return undefined;
	const removal = [
		// Not committed yet, removed by that commit, or added by it and removed in a merge.
		{ commit: "HEAD" },
		{ commit: `${change}^`, after: change },
		{ commit: change, after: "HEAD" },
	].find(({ commit }) => namesInCommit(dir, commit).has(time));
	if (removal === undefined) return undefined;
	const { commit, after } = removal;
	const before = namesInCommit(dir, commit);
	const left =
		after === undefined
			? namesByTime(read(join(dir, JOURNAL)))
			: namesInCommit(dir, after);
	const added = [...left.keys()].some((time) => !before.has(time));
	const rewritten = git(
		[
			"diff",
			"--name-only",
			"--diff-filter=M",
			commit,
			...(after === undefined ? [] : [after]),
			"--",
			"*.sql",
		],
		dir,
	);
	return added || rewritten ? undefined : commit;
};

const namesInCommit = (dir: string, commit: string): Map<number, string> =>
	namesByTime(git(["show", `${commit}:./${JOURNAL}`], dir));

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

/** The names end up in a printed command, so one that is more than a file name is left out. */
const FILE_NAME = /^\w[\w.-]*$/;

const namesByTime = (journal: string | undefined): Map<number, string> => {
	try {
		const { entries }: { entries: { when: unknown; tag: unknown }[] } =
			JSON.parse(journal ?? '{ "entries": [] }');
		return new Map(
			entries.flatMap(({ when, tag }) =>
				typeof when === "number" &&
				typeof tag === "string" &&
				FILE_NAME.test(tag)
					? [[when, tag]]
					: [],
			),
		);
	} catch {
		// Another tool's file with this name, or one with merge conflicts.
		return new Map();
	}
};

export const folderName = (cwd: string, dir: string): string =>
	`${relative(cwd, dir) || "."}/`;

const PARTS = "its .sql file, its snapshot and its entry in meta/_journal.json";
const PARTS_OF_SEVERAL =
	"their .sql files, their snapshots and their entries in meta/_journal.json";

export const partsOf = ({ length }: readonly unknown[]): string =>
	length === 1 ? PARTS : PARTS_OF_SEVERAL;

export const removedReason = (
	cwd: string,
	dir: string,
	{ names, commit, files, generatedWithout }: Removed,
): string => {
	const tags = [...names.values()];
	const [was, it] = tags.length === 1 ? ["was", "it"] : ["were", "them"];
	const restore = files
		? [
				`Restore ${it}:`,
				`git checkout ${commit} -- ${files.map((file) => quoteFlagValue(relative(cwd, join(dir, file)))).join(" ")}`,
			]
		: generatedWithout.length === 0
			? [`Restore ${partsOf(tags)} as of commit ${commit}.`]
			: [
					`Delete ${generatedWithout.join(", ")}, generated without ${it}: ${partsOf(generatedWithout)}. Keep a copy of SQL that you wrote yourself.`,
					`Then restore the same of ${tags.join(", ")} as of commit ${commit}, and generate your change again.`,
				];
	return [
		`The branch has applied ${tags.join(", ")}, which ${was} removed from ${folderName(cwd, dir)}.`,
		...restore,
		"To roll back a deploy, revert the code and keep the migrations.",
	].join("\n");
};

export const unknownWarning = (
	cwd: string,
	dir: string,
	missing: readonly AppliedMigration[],
): string => {
	const times = missing
		.map(({ createdAt }) =>
			new Date(createdAt).toISOString().slice(0, 16).replace("T", " "),
		)
		.join(", ");
	const [what, it, was] =
		missing.length === 1
			? ["a migration that isn't", "it", "it was"]
			: [`${missing.length} migrations that aren't`, "them", "they were"];
	return `The branch has applied ${what} in ${folderName(cwd, dir)}, generated at ${times} UTC. If somebody else deployed ${it}, pull their changes. If ${was} removed here, restore ${partsOf(missing)}.`;
};
