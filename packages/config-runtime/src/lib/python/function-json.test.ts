import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { functionJson, writeFunctionJson } from "./function-json.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-function-json-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("writes format 1 to .neon/function.json", async () => {
	const path = await writeFunctionJson(root, "main:app");
	expect(path).toBe(join(root, ".neon/function.json"));
	const text = readFileSync(path, "utf8");
	expect(text).toBe('{"format": 1, "app": "main:app", "python": "3.14"}\n');
	expect(JSON.parse(text)).toEqual({
		format: 1,
		app: "main:app",
		python: "3.14",
	});
});

test("keeps a dotted module path as it is", () => {
	expect(JSON.parse(functionJson("mysite.asgi:application"))).toMatchObject({
		app: "mysite.asgi:application",
	});
});
