import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";

test("the skill shows the example that e2e/skill.e2e.test.ts runs", async () => {
	const read = (path: string) =>
		readFile(new URL(path, import.meta.url), "utf8");
	const skill = await read("../skills/neon-auth-sdk/SKILL.md");
	const examples = [...skill.matchAll(/```ts\n(.*?)```/gs)];
	expect(examples.map(([, code]) => code)).toEqual([
		await read("../e2e/skill/sign-in.ts"),
	]);
});
