import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ResolvedFunctionConfig } from "@neon/config";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	bundleAsIs,
	concurrencyLimit,
	resolveEsbuildEntry,
} from "./function-source.js";
import { zipFunctionBundle } from "./function-zip.js";
import { unixModes } from "./python/test-utils.js";

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neon-fn-source-"));
});
afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

const buildDir = (files: Record<string, string>): string => {
	const outDir = join(root, `out-${Math.random().toString(36).slice(2)}`);
	for (const [rel, contents] of Object.entries(files)) {
		const abs = join(outDir, rel);
		mkdirSync(join(abs, ".."), { recursive: true });
		writeFileSync(abs, contents);
	}
	return outDir;
};

const noneFn = (source: string): ResolvedFunctionConfig => ({
	slug: "fn1",
	name: "Hello World",
	source,
	env: {},
	runtime: "nodejs24",
	bundler: "none",
});

describe("resolveEsbuildEntry", () => {
	test("returns a file source unchanged", async () => {
		const file = join(root, "custom.ts");
		writeFileSync(file, "export default {};\n");
		await expect(resolveEsbuildEntry(file)).resolves.toBe(file);
	});

	test("discovers index.ts over index.js over index.mjs", async () => {
		const dir = buildDir({
			"index.ts": "export default { ts: true };\n",
			"index.js": "export default { js: true };\n",
			"index.mjs": "export default { mjs: true };\n",
		});
		await expect(resolveEsbuildEntry(dir)).resolves.toBe(
			join(dir, "index.ts"),
		);
	});

	test("discovers index.js over index.mjs when no index.ts", async () => {
		const dir = buildDir({
			"index.js": "export default { js: true };\n",
			"index.mjs": "export default { mjs: true };\n",
		});
		await expect(resolveEsbuildEntry(dir)).resolves.toBe(
			join(dir, "index.js"),
		);
	});

	test("discovers index.mjs when it is the only source entry", async () => {
		const dir = buildDir({
			"index.mjs": "export default { mjs: true };\n",
		});
		await expect(resolveEsbuildEntry(dir)).resolves.toBe(
			join(dir, "index.mjs"),
		);
	});

	test("does not treat a directory named index.ts as the entry", async () => {
		const dir = buildDir({
			"index.js": "export default { js: true };\n",
		});
		mkdirSync(join(dir, "index.ts"));
		await expect(resolveEsbuildEntry(dir)).resolves.toBe(
			join(dir, "index.js"),
		);
	});

	test("rejects a directory with no source entry file", async () => {
		const dir = buildDir({ "handler.ts": "export default {};\n" });
		await expect(resolveEsbuildEntry(dir)).rejects.toThrow(
			/Expected one of: index\.ts, index\.js, index\.mjs/,
		);
	});

	test("rejects a missing path", async () => {
		await expect(
			resolveEsbuildEntry(join(root, "does-not-exist")),
		).rejects.toThrow(/does not exist/);
	});
});

describe("bundleAsIs", () => {
	test.each([
		"no-bundle",
		"none",
	] as const)("%s preserves executable files but not special permission bits", async (via) => {
		const source = buildDir({
			"index.mjs": "export default {};",
			"browser/tool": "#!/bin/sh\necho ok\n",
			"browser/data.txt": "plain data",
		});
		chmodSync(join(source, "browser/tool"), 0o4750);
		chmodSync(join(source, "browser/data.txt"), 0o600);
		const fn = noneFn(source);
		const zip = await zipFunctionBundle(
			fn.slug,
			await bundleAsIs(fn, { via }),
		);
		expect(unixModes(zip)).toEqual(
			new Map([
				["index.mjs", 0o644],
				["browser/tool", 0o755],
				["browser/data.txt", 0o644],
			]),
		);
	});

	test("names a file too large to read", async () => {
		const source = buildDir({
			"index.mjs": "export default {};",
			"data/model.bin": "",
		});
		const large = join(source, "data/model.bin");
		// Sparse, so it takes no disk space.
		truncateSync(large, 3 * 1024 ** 3);

		await expect(bundleAsIs(noneFn(source))).rejects.toMatchObject({
			name: "PlatformError",
			message: expect.stringContaining(`${large} is over 2 GiB`),
		});
	});

	test("an entry replaced in the file map does not inherit the file's mode", async () => {
		const source = buildDir({
			"index.mjs": "export default {};",
			"browser/tool": "#!/bin/sh\necho ok\n",
		});
		chmodSync(join(source, "browser/tool"), 0o755);
		const fn = noneFn(source);
		const bundle = await bundleAsIs(fn);
		bundle["browser/tool"] = new TextEncoder().encode("patched");
		expect(unixModes(await zipFunctionBundle(fn.slug, bundle))).toEqual(
			new Map([
				["index.mjs", 0o644],
				["browser/tool", undefined],
			]),
		);
	});

	test("ships every file in the directory, preserving nested structure", async () => {
		const source = buildDir({
			"index.mjs": "export default { fetch: () => new Response('ok') };",
			"chunk-abc.mjs": "export const x = 1;",
			"studio/index.html": "<!doctype html><title>Studio</title>",
			"studio/assets/app.js": "console.log('studio');",
		});

		const bundle = await bundleAsIs(noneFn(source));

		expect(Object.keys(bundle).sort()).toEqual([
			"chunk-abc.mjs",
			"index.mjs",
			"studio/assets/app.js",
			"studio/index.html",
		]);
		expect(new TextDecoder().decode(bundle["studio/assets/app.js"])).toBe(
			"console.log('studio');",
		);
	});

	test("omits the nested cache through symlinks but keeps adjacent assets", async () => {
		const source = buildDir({
			"index.js": "export default {};",
			".state/cache/branch/fn-app": "digest",
			".state/cache-assets/app.js": "export default {};",
		});
		const functionCacheDir = join(source, ".state", "cache");
		const branch = join(functionCacheDir, "branch");
		symlinkSync(branch, join(source, "alias"));
		symlinkSync(join(branch, "fn-app"), join(source, "copy"));
		const bundle = await bundleAsIs(noneFn(source), { functionCacheDir });
		expect(Object.keys(bundle).sort()).toEqual([
			".state/cache-assets/app.js",
			"index.js",
		]);
	});

	test("ships a directory that has both index.ts and index.js", async () => {
		const source = buildDir({
			"index.ts": "export default {};\n",
			"index.js":
				"export default { fetch() { return new Response('ok'); } };\n",
		});
		const bundle = await bundleAsIs(noneFn(source));
		expect(Object.keys(bundle).sort()).toEqual(["index.js", "index.ts"]);
	});

	test("zips a single index.mjs file", async () => {
		const file = join(root, "index.mjs");
		writeFileSync(file, "export default {};\n");
		const bundle = await bundleAsIs(noneFn(file));
		expect(Object.keys(bundle)).toEqual(["index.mjs"]);
	});

	test("zips a single index.js file", async () => {
		const file = join(
			buildDir({ "index.js": "export default {};\n" }),
			"index.js",
		);
		const bundle = await bundleAsIs(noneFn(file));
		expect(Object.keys(bundle)).toEqual(["index.js"]);
	});

	test("rejects a directory with no archive entry at its root", async () => {
		const source = buildDir({
			"server/index.mjs": "export default {};",
		});
		await expect(bundleAsIs(noneFn(source))).rejects.toThrow(
			/no entry module at its root/,
		);
	});

	test("rejects a directory that only has index.ts", async () => {
		const source = buildDir({
			"index.ts": "export default {};\n",
		});
		await expect(bundleAsIs(noneFn(source))).rejects.toThrow(
			/bundler is "none".*TypeScript/,
		);
	});

	test("rejects a file named index.ts", async () => {
		const file = join(root, "index.ts");
		writeFileSync(file, "export default {};\n");
		await expect(bundleAsIs(noneFn(file))).rejects.toThrow(
			/bundler is "none".*TypeScript/,
		);
	});

	test("rejects a file not named index.mjs or index.js", async () => {
		const file = join(root, "handler.mjs");
		writeFileSync(file, "export default {};\n");
		await expect(bundleAsIs(noneFn(file))).rejects.toThrow(
			new RegExp(`named "${basename(file)}"`),
		);
	});

	test("uses the --no-bundle wording when via is no-bundle", async () => {
		const file = join(root, "index.ts");
		writeFileSync(file, "export default {};\n");
		await expect(
			bundleAsIs(noneFn(file), { via: "no-bundle" }),
		).rejects.toThrow(/omit --no-bundle/);
	});

	test("rejects a source that does not exist", async () => {
		await expect(
			bundleAsIs(noneFn(join(root, "does-not-exist"))),
		).rejects.toThrow(/does not exist/);
	});

	test("rejects a symlink that points outside the source directory", async () => {
		const secret = join(root, "secret.env");
		writeFileSync(secret, "LEAK=1\n");
		const source = buildDir({
			"index.mjs": "export default {};\n",
		});
		symlinkSync(secret, join(source, "leak.env"));
		await expect(bundleAsIs(noneFn(source))).rejects.toThrow(
			/symlink that points outside the directory/,
		);
	});

	test("ships a symlink to a file inside the source directory", async () => {
		const source = buildDir({
			"index.mjs": "export default {};\n",
			"chunk.mjs": "export const x = 1;\n",
		});
		symlinkSync(join(source, "chunk.mjs"), join(source, "alias.mjs"));
		const bundle = await bundleAsIs(noneFn(source));
		expect(Object.keys(bundle).sort()).toEqual([
			"alias.mjs",
			"chunk.mjs",
			"index.mjs",
		]);
		expect(new TextDecoder().decode(bundle["alias.mjs"])).toBe(
			"export const x = 1;\n",
		);
	});

	test("ships a symlink to a directory inside the source directory", async () => {
		const source = buildDir({
			"index.mjs": "export default {};\n",
			"lib/chunk.mjs": "export const x = 1;\n",
		});
		symlinkSync(join(source, "lib"), join(source, "vendor"));
		const bundle = await bundleAsIs(noneFn(source));
		expect(Object.keys(bundle).sort()).toEqual([
			"index.mjs",
			"lib/chunk.mjs",
			"vendor/chunk.mjs",
		]);
		expect(new TextDecoder().decode(bundle["vendor/chunk.mjs"])).toBe(
			"export const x = 1;\n",
		);
	});

	test("does not follow a cycle of in-tree directory symlinks", async () => {
		const source = buildDir({
			"index.mjs": "export default {};\n",
		});
		mkdirSync(join(source, "a"));
		mkdirSync(join(source, "b"));
		symlinkSync(join(source, "b"), join(source, "a", "to-b"));
		symlinkSync(join(source, "a"), join(source, "b", "to-a"));
		const bundle = await bundleAsIs(noneFn(source));
		expect(Object.keys(bundle)).toEqual(["index.mjs"]);
	});
});

describe("concurrencyLimit", () => {
	test("runs at most that many tasks at once, and every task", async () => {
		const limit = concurrencyLimit(3);
		let active = 0;
		let peak = 0;
		const results = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				limit(async () => {
					active++;
					peak = Math.max(peak, active);
					await new Promise((resolve) =>
						setTimeout(resolve, 1 + (i % 4)),
					);
					active--;
					return i;
				}),
			),
		);
		expect(peak).toBe(3);
		expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i));
	});

	test("frees the slot of a task that fails", async () => {
		const limit = concurrencyLimit(1);
		await expect(
			limit(async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		await expect(limit(async () => "next")).resolves.toBe("next");
	});
});
