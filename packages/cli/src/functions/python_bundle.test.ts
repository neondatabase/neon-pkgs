import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { buildPythonFunctionBundle } from "@neon/config-runtime";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	declaredPythonFunction,
	packagePythonFunction,
} from "./python_bundle.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neon-python-bundle-cli-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

describe("declaredPythonFunction", () => {
	test("reads a python314 function's source, entrypoint and build from neon.ts", async () => {
		writeFileSync(
			join(dir, "neon.ts"),
			[
				'import { defineConfig } from "@neon/config/v1";',
				"export default defineConfig({",
				"  functions: {",
				'    api: { name: "api", source: "./api", runtime: "python314", entrypoint: "main:app", build: "make static", env: { MODE: "prod" } },',
				'    web: { name: "web", source: "./web/index.ts" },',
				"  },",
				"});",
				"",
			].join("\n"),
		);
		const location = { cwd: dir, contextFile: join(dir, ".neon") };
		expect(await declaredPythonFunction("api", location)).toEqual({
			source: join(dir, "api"),
			entrypoint: "main:app",
			build: "make static",
			env: { MODE: "prod" },
		});
		// A Node function, or one neon.ts doesn't declare, gives no Python defaults.
		expect(await declaredPythonFunction("web", location)).toBeUndefined();
		expect(await declaredPythonFunction("other", location)).toBeUndefined();
	});

	test("is undefined without a neon.ts", async () => {
		expect(
			await declaredPythonFunction("api", {
				cwd: dir,
				contextFile: join(dir, ".neon"),
			}),
		).toBeUndefined();
	});
});

describe("packagePythonFunction", () => {
	test("uses NEON_UV and returns the bundle's ZIP", async () => {
		vi.stubEnv("NEON_UV", "/opt/uv");
		const build = vi.fn(async () => ({
			zip: new Uint8Array([1, 2]),
			distributions: [],
			files: 1,
			uncompressedBytes: 2,
		}));
		const zip = await packagePythonFunction(
			{ slug: "api", source: dir, entrypoint: "main:app" },
			build as unknown as typeof buildPythonFunctionBundle,
		);
		expect(Array.from(zip)).toEqual([1, 2]);
		expect(build).toHaveBeenCalledWith(
			expect.objectContaining({
				slug: "api",
				source: dir,
				entrypoint: "main:app",
				uvOverride: "/opt/uv",
			}),
		);
	});
});
