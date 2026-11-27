import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { inspectPythonProject } from "./inspect.js";
import { findTestPython, PYTHON_SKIP_REASON, writeTree } from "./test-utils.js";

const python = findTestPython();

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-inspect-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const inspect = (entrypoint?: string) =>
	inspectPythonProject({
		slug: "api",
		source: join(root, "api"),
		python: python ?? "python3.14",
		entrypoint,
	});

describe.skipIf(python === undefined)(
	`inspectPythonProject ${python ? "" : PYTHON_SKIP_REASON}`,
	() => {
		test("reports the lock and the app with its framework", async () => {
			writeTree(root, {
				".git/": null,
				"api/pyproject.toml": "",
				"api/uv.lock": "",
				"api/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
			});
			const result = await inspect();
			expect(result.lock).toEqual({ path: join(root, "api/uv.lock") });
			expect(result.app).toMatchObject({
				app: "main:app",
				via: "convention",
				framework: { name: "fastapi", wsgi: false },
			});
			expect(result.wsgiWarning).toBeUndefined();
		});

		test("reports, rather than throws, a missing lock and a missing app", async () => {
			writeTree(root, { ".git/": null, "api/pyproject.toml": "" });
			const result = await inspect();
			expect(result.lock).toEqual({
				missing: expect.stringContaining("Run `uv lock`"),
			});
			expect(result.app).toEqual({
				error: expect.stringContaining("couldn't find the app"),
			});
		});

		test("checks a given entrypoint, including under src/", async () => {
			writeTree(root, {
				".git/": null,
				"api/pyproject.toml": "",
				"api/src/service/web.py": "server = 1\n",
			});
			await expect(inspect("service.web:server")).resolves.toMatchObject({
				app: { app: "service.web:server", via: "given" },
			});
			await expect(inspect("service.web:srever")).resolves.toMatchObject({
				app: {
					error: expect.stringContaining('Did you mean "server"?'),
				},
			});
		});

		test("warns about an unwrapped Flask app", async () => {
			writeTree(root, {
				".git/": null,
				"api/pyproject.toml": "",
				"api/app.py":
					"from flask import Flask\napp = Flask(__name__)\n",
			});
			const result = await inspect();
			expect(result.app).toMatchObject({
				framework: { name: "flask", wsgi: true },
			});
			expect(result.wsgiWarning).toContain("Wrap it with a2wsgi");
		});
	},
);
