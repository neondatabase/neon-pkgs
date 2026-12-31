import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { pendingMigrations } from "./migrations.js";
import {
	missingMigrations,
	removedFromCheckout,
	removedReason,
	withoutOtherJournals,
} from "./missing_migrations.js";

/** A migration generated at `time` whose file has the hash `hash`. */
const at = (time: number, hash = `hash-${time}`) => ({
	createdAt: time,
	hash,
});

describe("missingMigrations", () => {
	const missing = (
		folder: ReturnType<typeof at>[],
		applied: ReturnType<typeof at>[],
	) => {
		const migrations = folder.map((one) => ({
			...one,
			name: `m${one.createdAt}`,
			statements: [],
		}));
		const pending = pendingMigrations(
			{ dir: "", oneTransaction: true, migrations },
			applied,
		);
		return missingMigrations({ migrations, pending }, applied).map(
			({ createdAt }) => createdAt,
		);
	};

	test.each([
		["nothing applied yet", [at(1), at(2)], [], []],
		["everything applied", [at(1), at(2)], [at(1), at(2)], []],
		["a pending one", [at(1), at(2)], [at(1)], []],
		["the newest removed", [at(1)], [at(1), at(2)], [2]],
		["the two newest removed", [at(1)], [at(1), at(2), at(3)], [2, 3]],
		[
			"removed, and generated again",
			[at(1), at(9, "hash-2")],
			[at(1), at(2)],
			[2],
		],
		["another line ending", [at(1), at(2, "crlf")], [at(1), at(2)], []],
		[
			"the same file with an earlier time",
			[at(1), at(2, "hash-3")],
			[at(1), at(3)],
			[],
		],
		["all squashed, not applied", [at(9)], [at(1), at(2)], []],
		[
			"all squashed, recorded as applied",
			[at(9)],
			[at(1), at(2), at(9)],
			[],
		],
		[
			"all squashed, under the last time",
			[at(2, "squashed")],
			[at(1), at(2)],
			[],
		],
		["some squashed", [at(1), at(9)], [at(1), at(2), at(3), at(9)], []],
		["the table of another folder", [at(1), at(3)], [at(2), at(4)], []],
	])("%s", (_, folder, applied, expected) => {
		expect(missing(folder, applied)).toEqual(expected);
	});
});

describe("with a repository", () => {
	let root: string;
	let dir: string;

	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	/** The folder as drizzle-kit writes it. */
	const journal = (folder: string, times: number[]) => {
		const path = join(root, folder);
		mkdirSync(join(path, "meta"), { recursive: true });
		for (const file of readdirSync(path)) {
			if (
				/^m\d+\.sql$/.test(file) &&
				!times.includes(Number(file.slice(1, -4)))
			) {
				rmSync(join(path, file));
				rmSync(
					join(path, "meta", `${file.slice(0, -4)}_snapshot.json`),
				);
			}
		}
		for (const time of times) {
			const sql = join(path, `m${time}.sql`);
			if (!existsSync(sql)) writeFileSync(sql, `SELECT ${time}`);
			writeFileSync(join(path, "meta", `m${time}_snapshot.json`), "{}");
		}
		writeFileSync(
			join(path, "meta", "_journal.json"),
			JSON.stringify({
				entries: times.map((when) => ({ when, tag: `m${when}` })),
			}),
		);
	};
	const commit = (folder: string, times: number[]) => {
		journal(folder, times);
		git("add", "-A");
		git("commit", "-qm", `${folder} ${times.join(" ")}`);
		return git("rev-parse", "--short", "HEAD");
	};

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "neon-missing-")));
		dir = join(root, "db");
		git("init", "-q", "-b", "main");
		git("config", "user.name", "test");
		git("config", "user.email", "test@example.com");
		git("config", "commit.gpgsign", "false");
		git("config", "core.hooksPath", "/dev/null");
		commit("db", [1001]);
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const removed = (...times: number[]) => {
		const found = removedFromCheckout(
			dir,
			times.map((time) => at(time)),
		);
		return found && [found.commit, ...found.names.values()];
	};

	test("names what a commit removed, and a commit that has it", () => {
		const added = commit("db", [1001, 1002]);
		commit("db", [1001]);
		commit("db", [1001, 1009]);
		expect(removed(1002)).toEqual([added, "m1002"]);
	});

	test("names both when they were removed one after the other", () => {
		commit("db", [1001, 1002]);
		const both = commit("db", [1001, 1002, 1003]);
		commit("db", [1001, 1002]);
		commit("db", [1001]);
		expect(removed(1002, 1003)).toEqual([both, "m1002", "m1003"]);
	});

	test("finds one whose removal is not committed", () => {
		const added = commit("db", [1001, 1002]);
		journal("db", [1001]);
		expect(removed(1002)).toEqual([added, "m1002"]);
	});

	test("finds one that a merge removed", () => {
		const added = commit("db", [1001, 1002]);
		git("checkout", "-qb", "other", "HEAD^");
		writeFileSync(join(root, "other.txt"), "");
		git("add", "-A");
		git("commit", "-qm", "other");
		git("checkout", "-q", "main");
		git("merge", "-q", "--no-commit", "--no-ff", "other");
		commit("db", [1001]);
		expect(removed(1002)).toEqual([added, "m1002"]);
	});

	test("finds one next to a newer one that it never had", () => {
		const added = commit("db", [1001, 1002]);
		commit("db", [1001]);
		expect(removed(1002, 1003)).toEqual([added, "m1002"]);
	});

	test("takes one that a new migration replaced for squashed", () => {
		commit("db", [1001, 1002, 1003]);
		journal("db", [1001, 1009]);
		expect(removed(1002, 1003)).toBeUndefined();
		commit("db", [1001, 1009]);
		expect(removed(1002, 1003)).toBeUndefined();
	});

	test("takes one whose SQL moved into an older migration for squashed", () => {
		commit("db", [1001, 1002, 1003]);
		writeFileSync(join(dir, "m1002.sql"), "SELECT 1002; SELECT 1003");
		commit("db", [1001, 1002]);
		expect(removed(1003)).toBeUndefined();
	});

	test("prints a command only when it overwrites nothing", () => {
		const added = commit("db", [1001, 1002]);
		commit("db", [1001]);
		const reason = (...pending: number[]) => {
			const found = removedFromCheckout(
				dir,
				[at(1002)],
				pending.map((time) => ({
					...at(time),
					name: `m${time}`,
					statements: [],
				})),
			);
			if (!found) throw new Error("not found");
			return removedReason(root, dir, found);
		};
		const command = `git checkout ${added} -- db/m1002.sql db/meta/m1002_snapshot.json db/meta/_journal.json`;
		expect(reason()).toContain(command);
		execFileSync("sh", ["-c", command], { cwd: root });
		expect(git("diff", added)).toBe("");

		journal("db", [1001, 1009]);
		expect(reason(1009)).toBe(
			`The branch has applied m1002, which was removed from db/.
Delete m1009, generated without it: its .sql file, its snapshot and its entry in meta/_journal.json. Keep a copy of SQL that you wrote yourself.
Then restore the same of m1002 as of commit ${added}, and generate your change again.
To roll back a deploy, revert the code and keep the migrations.`,
		);
		// The branch has applied m1009 too, so it stays.
		expect(reason()).toContain(
			`Restore its .sql file, its snapshot and its entry in meta/_journal.json as of commit ${added}.`,
		);
		expect(reason()).not.toMatch(/Delete|git checkout/);

		journal("db", [1001]);
		writeFileSync(join(dir, "m1002.sql"), "mine");
		expect(reason()).not.toContain("git checkout");
		rmSync(join(dir, "m1002.sql"));
		expect(reason()).toContain("git checkout");
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ entries: [{ when: 1001, tag: "renamed" }] }),
		);
		expect(reason()).not.toContain("git checkout");
	});

	test("prints no command that would bring back only a part", () => {
		commit("db", [1001, 1002, 1003]);
		commit("db", [1001]);
		const found = removedFromCheckout(dir, [at(1002)]);
		expect(found?.names).toEqual(new Map([[1002, "m1002"]]));
		expect(found?.files).toBeUndefined();
	});

	test.each([
		"*",
		"../x",
		"a'; b; '",
		"a\nb",
		":(top)x",
	])("doesn't print the name %j", (tag) => {
		const path = join(dir, "meta", "_journal.json");
		const entries = [{ when: 1001, tag: "m1001" }];
		writeFileSync(
			path,
			JSON.stringify({ entries: [...entries, { when: 1002, tag }] }),
		);
		git("commit", "-qam", "add");
		writeFileSync(path, JSON.stringify({ entries }));
		git("commit", "-qam", "remove");
		expect(removed(1002)).toBeUndefined();
	});

	test("doesn't know one that is only on another branch, or outside a repository", () => {
		git("checkout", "-qb", "colleague");
		commit("db", [1001, 1002]);
		git("checkout", "-q", "main");
		expect(removed(1002)).toBeUndefined();
		rmSync(join(root, ".git"), { recursive: true });
		expect(removed(1002)).toBeUndefined();
		expect(withoutOtherJournals(dir, [at(1002)])).toEqual([at(1002)]);
	});

	test("leaves out what another journal of the repository has", () => {
		journal("apps/admin/drizzle", [1002]);
		expect(withoutOtherJournals(dir, [at(1002), at(1003)])).toEqual([
			at(1003),
		]);
		commit("apps/admin/drizzle", [1002]);
		rmSync(join(root, "apps"), { recursive: true });
		expect(withoutOtherJournals(dir, [at(1002)])).toEqual([at(1002)]);
	});
});
