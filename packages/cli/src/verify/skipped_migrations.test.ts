import { describe, expect, test } from "vitest";
import type { SourceMigration } from "./migrations.js";
import { skippedMigrations, skippedReason } from "./skipped_migrations.js";

/** A migration generated at `time` whose file has the hash `hash`. */
const at = (time: number, hash = `hash-${time}`) => ({
	name: `m${time}`,
	statements: [],
	createdAt: time,
	hash,
});

describe("skippedMigrations", () => {
	test.each([
		["nothing applied yet", [at(1), at(2)], [], []],
		["everything applied", [at(1), at(2)], [at(1), at(2)], []],
		["a pending one", [at(1), at(2)], [at(1)], []],
		["merged second", [at(1), at(2), at(3)], [at(1), at(3)], ["m2"]],
		[
			"merged second, next to a pending one",
			[at(1), at(2), at(3), at(4)],
			[at(1), at(3)],
			["m2"],
		],
		[
			"merged second, before the newer one was pulled",
			[at(1), at(2)],
			[at(1), at(3)],
			["m2"],
		],
		[
			"merged second, with the SQL of an applied one",
			[at(1), at(2, "hash-3"), at(3)],
			[at(1), at(3)],
			["m2"],
		],
		[
			"another line ending",
			[at(1), at(2, "crlf"), at(3)],
			[at(1), at(2), at(3)],
			[],
		],
		[
			"the same file with an earlier time",
			[at(1), at(2, "hash-3")],
			[at(1), at(3)],
			[],
		],
		[
			"every file with an earlier time",
			[at(1), at(2, "hash-b"), at(3, "hash-c")],
			[at(1), at(3, "hash-b"), at(4, "hash-c")],
			[],
		],
		[
			"merged second, with the time of an applied one",
			[at(1), at(2), { ...at(2, "hash-c"), name: "other" }, at(4)],
			[at(1), at(2), at(4)],
			["other"],
		],
		[
			"another line ending, and a pending one with the applied SQL",
			[at(1), at(2, "crlf"), at(3), at(4, "hash-2")],
			[at(1), at(2), at(3)],
			[],
		],
		["a baseline, last one recorded", [at(1), at(2), at(3)], [at(3)], []],
		[
			"a baseline, recorded at another time",
			[at(1), at(2), at(3), at(5)],
			[at(4, "baseline"), at(5)],
			[],
		],
		[
			"merged second, after a baseline",
			[at(1), at(2), at(3), at(4)],
			[at(2), at(4)],
			["m3"],
		],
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
		[
			"files without times",
			[{ name: "001", statements: [] }] satisfies SourceMigration[],
			[],
			[],
		],
	])("%s", (_, folder, applied, expected) => {
		expect(
			skippedMigrations(folder, applied).map(({ name }) => name),
		).toEqual(expected);
	});
});

describe("skippedReason", () => {
	const main = {
		branchId: "br-main",
		branchName: "main",
		usedDefault: false,
		isDefault: true,
	};
	const dev = {
		branchId: "br-dev",
		branchName: "dev",
		usedDefault: false,
		isDefault: false,
		parentId: "br-main",
	};
	const named = (time: number, name: string) => ({ ...at(time), name });
	const reason = (
		{
			skipped,
			pending = [],
			last,
		}: {
			skipped: SourceMigration[];
			pending?: SourceMigration[];
			last: ReturnType<typeof at>;
		},
		branch = main,
	) =>
		skippedReason(
			"/app",
			{
				dir: "/app/drizzle",
				oneTransaction: true,
				appliedTable: {
					schema: "drizzle",
					table: "__drizzle_migrations",
				},
				migrations: [at(1), ...skipped, last, ...pending],
			},
			{ skipped, pending, applied: [at(1), last] },
			"project-a",
			branch,
		);

	test("on the default branch, says how to apply it or record it", () => {
		expect(
			reason({ skipped: [at(2)], last: at(3) }),
		).toBe(`m2 is in drizzle/, but the branch never applied it. Drizzle skips it, because the branch has applied m3, which is newer.
To apply it, first copy any SQL that you added to its file by hand. Delete its .sql file, its snapshot and its entry in meta/_journal.json. Then generate it again with drizzle-kit.
Only if the schema of main already has its changes, record it instead. Otherwise they are never applied:
INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ('hash-2', 2);`);
	});

	test("on another branch, says first how to catch up with the parent", () => {
		expect(
			reason({ skipped: [at(2), at(3)], last: at(4) }, dev),
		).toBe(`m2, m3 are in drizzle/, but the branch never applied them. Drizzle skips them, because the branch has applied m4, which is newer.
If the parent of dev has applied them, dev is behind. Reset it, which discards the data and schema changes of dev:
neon branches reset br-dev --parent --project-id project-a
Otherwise, to apply them, first copy any SQL that you added to their files by hand. Delete their .sql files, their snapshots and their entries in meta/_journal.json. Then generate them again with drizzle-kit.
Only if the schema of dev already has their changes, record them instead. Otherwise they are never applied:
INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ('hash-2', 2), ('hash-3', 3);`);
	});

	test.each([
		[
			"one number",
			{ skipped: [named(2, "0001_phone")] },
			"Delete its .sql file and its entry in meta/_journal.json. meta/0001_snapshot.json must be the one generated with 0001_topic. If a merge kept the other one, restore it from the commit that added 0001_topic. Then generate it again with drizzle-kit.",
		],
		[
			"one of two numbers",
			{ skipped: [named(2, "0001_phone"), named(3, "0002_type")] },
			"Delete their .sql files, their snapshots and their entries in meta/_journal.json. meta/0001_snapshot.json must be the one generated with 0001_topic. If a merge kept the other one, restore it from the commit that added 0001_topic. Then generate them again with drizzle-kit.",
		],
		[
			"a pending one, whose snapshot can have the change",
			{
				skipped: [named(2, "0001_phone")],
				pending: [named(5, "0002_later")],
			},
			"Delete it and the pending 0002_later: their .sql files, their snapshots and their entries in meta/_journal.json. meta/0001_snapshot.json must be the one generated with 0001_topic. If a merge kept the other one, restore it from the commit that added 0001_topic. Then generate your changes again with drizzle-kit.",
		],
	])("says which snapshot has to stay: %s", (_, folder, advice) => {
		expect(reason({ ...folder, last: named(4, "0001_topic") })).toContain(
			`\nTo apply ${folder.skipped.length === 1 ? "it" : "them"}, first copy any SQL that you added to ${folder.skipped.length === 1 && !("pending" in folder) ? "its file" : "their files"} by hand. ${advice}`,
		);
	});
});
