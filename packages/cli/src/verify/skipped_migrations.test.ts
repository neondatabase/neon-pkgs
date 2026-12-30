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
	const [first, second, third] = [at(1), at(2), at(3)];
	const source = {
		dir: "/app/drizzle",
		oneTransaction: true,
		appliedTable: { schema: "drizzle", table: "__drizzle_migrations" },
		migrations: [first, second, third],
	};

	test("on the default branch, says how to apply it or record it", () => {
		expect(
			skippedReason("/app", source, [second], [first, third], {
				branchId: "br-main",
				branchName: "main",
				usedDefault: false,
				isDefault: true,
			}),
		).toBe(`m2 is in drizzle/, but the branch never applied it. Drizzle skips it, because the branch has applied m3, which is newer.
To apply it, delete its .sql file, its snapshot and its entry in meta/_journal.json, and generate it again. Save a copy of SQL that you wrote yourself.
If the database already has its changes, record it instead:
INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ('hash-2', 2);`);
	});

	test("on another branch, says first how to catch up with the parent", () => {
		const reason = skippedReason(
			"/app",
			source,
			[second, third],
			[first, at(4)],
			{
				branchId: "br-dev",
				branchName: "dev",
				usedDefault: false,
				isDefault: false,
				parentId: "br-main",
			},
		);
		expect(reason).toContain(
			`m2, m3 are in drizzle/, but the branch never applied them. Drizzle skips them, because the branch has applied one that is newer.
If the parent of dev has applied them, dev is behind. Reset it, which discards the data and schema changes of dev:
neon branches reset br-dev --parent
Otherwise, to apply them, delete their .sql files, `,
		);
		expect(reason).toContain("VALUES ('hash-2', 2), ('hash-3', 3);");
	});

	test("keeps the snapshot file that an applied one with the same number shares", () => {
		const named = (time: number, name: string) => ({ ...at(time), name });
		const phone = named(2, "0001_phone");
		const more = named(3, "0002_phone_type");
		const topic = named(4, "0001_topic");
		const advice = (skipped: SourceMigration[]) =>
			skippedReason(
				"/app",
				{ ...source, migrations: [at(1), ...skipped, topic] },
				skipped,
				[at(1), at(4)],
				{ branchId: "br-main", branchName: "main", usedDefault: true },
			).split("\n")[1];
		expect(advice([phone])).toBe(
			"To apply it, delete its .sql file and its entry in meta/_journal.json, and generate it again. Keep meta/0001_snapshot.json in the version of 0001_topic. Save a copy of SQL that you wrote yourself.",
		);
		expect(advice([phone, more])).toBe(
			"To apply them, delete their .sql files, their snapshots and their entries in meta/_journal.json, and generate them again. Keep meta/0001_snapshot.json in the version of 0001_topic. Save a copy of SQL that you wrote yourself.",
		);
	});
});
