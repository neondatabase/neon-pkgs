import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { buildPythonFunctionBundle } from "@neon/config-runtime";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { packagePythonFunction } from "./python_bundle.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neon-python-bundle-cli-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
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
