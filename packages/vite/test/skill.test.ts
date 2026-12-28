import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";
import { expect, onTestFinished, test } from "vitest";
import { branch, copyFixture, viteConfig } from "./app";

const files = ["neon.ts", "vite.config.ts", "functions/chat.ts", "web/chat.ts"];

test("the app in the skill reaches its Function from the page's origin", async () => {
	const root = await copyFixture(branch, "skill");
	const { plugins: _, ...config } = viteConfig(root);
	const server = await createServer({
		...config,
		configFile: join(root, "vite.config.ts"),
		envDir: join(root, "web"),
	});
	onTestFinished(() => server.close());
	await server.listen();
	const { send } = await server.ssrLoadModule("/web/chat.ts");
	expect(await send("hi")).toEqual({ reply: "You said: hi" });

	const { functionUrl } = await server.ssrLoadModule("@neon/vite/client");
	const preflight = await fetch(functionUrl("chat"), { method: "OPTIONS" });
	const page = server.resolvedUrls?.local[0] ?? "";
	expect(preflight.headers.get("access-control-allow-origin")).toBe(
		new URL(page).origin,
	);
});

test("the skill shows the files that are tested here", async () => {
	const skill = await readFile(
		join(import.meta.dirname, "../skills/neon-vite/SKILL.md"),
		"utf8",
	);
	const examples = [...skill.matchAll(/^`(\S+)`:\n\n```ts\n(.*?)```/gms)];
	const shown = examples.map(([, file, code]) => [file, code]);
	expect(shown).toEqual(
		await Promise.all(
			files.map(async (file) => [
				file,
				await readFile(
					join(import.meta.dirname, "skill", file),
					"utf8",
				),
			]),
		),
	);
});
