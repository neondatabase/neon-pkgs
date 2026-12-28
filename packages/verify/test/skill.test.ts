import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { testPool } from "./pool.js";
import { raceForLastSeat } from "./skill/last-seat.js";

test("the example in the skill sells the last seat once", async () => {
	const pool = await testPool(`
		CREATE TABLE workspaces (id int PRIMARY KEY, seats int NOT NULL);
		INSERT INTO workspaces VALUES (1, 1);
	`);
	expect((await raceForLastSeat(pool)).sort()).toEqual([201, 409]);
});

test("the skill shows the example that is tested here", async () => {
	const read = (path: string) =>
		readFile(new URL(path, import.meta.url), "utf8");
	const skill = await read("../skills/neon-verify/SKILL.md");
	const examples = [...skill.matchAll(/```ts\n(.*?)```/gs)];
	expect(examples.map(([, code]) => code)).toEqual([
		await read("skill/last-seat.ts"),
	]);
});
