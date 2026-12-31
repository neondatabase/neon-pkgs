import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPlatformError } from "@neon/config";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	assertRuntimeUnchanged,
	detectSourceRuntime,
	findUvLock,
} from "./detect.js";
import { writeTree } from "./test-utils.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(realpathSync(tmpdir()), "neon-python-detect-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const tree = (files: Record<string, string | null>): void =>
	writeTree(root, files);

const detect = (source: string) =>
	detectSourceRuntime({ slug: "api", source: join(root, source) });

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
	const error = await promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(err: unknown) => err,
	);
	expect(isPlatformError(error)).toBe(true);
	return error as Error;
};

describe("detectSourceRuntime", () => {
	test("a directory with pyproject.toml is Python", async () => {
		tree({
			"api/pyproject.toml": "[project]\nname = 'api'\n",
			"api/main.py": "",
		});
		await expect(detect("api")).resolves.toEqual({
			runtime: "python314",
			found: "pyproject.toml",
		});
	});

	test.each([
		"index.ts",
		"index.js",
		"index.mjs",
	])("a directory with %s is Node, even with a pyproject.toml", async (entry) => {
		tree({ [`api/${entry}`]: "", "api/pyproject.toml": "" });
		await expect(detect("api")).resolves.toEqual({
			runtime: "nodejs24",
			found: entry,
		});
	});

	test("a directory named index.ts doesn't count as a Node entry", async () => {
		tree({ "api/index.ts": null, "api/pyproject.toml": "" });
		await expect(detect("api")).resolves.toMatchObject({
			runtime: "python314",
		});
	});

	test("a file source is Node", async () => {
		tree({ "src/hello.ts": "" });
		await expect(detect("src/hello.ts")).resolves.toEqual({
			runtime: "nodejs24",
			found: "hello.ts",
		});
	});

	test("a missing source, or one with neither marker, suggests nothing", async () => {
		await expect(detect("nope")).resolves.toBeUndefined();
		tree({ "api/README.md": "" });
		await expect(detect("api")).resolves.toBeUndefined();
	});

	test("only requirements.txt fails with the two conversion commands", async () => {
		tree({ "api/requirements.txt": "fastapi\n", "api/app.py": "" });
		const error = await rejection(detect("api"));
		expect(error.message).toContain(
			"has a requirements.txt but no pyproject.toml",
		);
		expect(error.message).toContain("uv init --bare --python 3.14");
		expect(error.message).toContain("uv add -r requirements.txt");
	});

	test.each([
		"setup.py",
		"Pipfile",
	])("only %s fails with how to convert it", async (file) => {
		tree({ [`api/${file}`]: "" });
		const error = await rejection(detect("api"));
		expect(error.message).toContain(`has a ${file} but no pyproject.toml`);
		expect(error.message).toContain("uv init --bare --python 3.14");
		expect(error.message).toContain("uv add");
	});

	test("a Node entry still wins over requirements.txt", async () => {
		tree({ "api/index.js": "", "api/requirements.txt": "" });
		await expect(detect("api")).resolves.toMatchObject({
			runtime: "nodejs24",
		});
	});
});

describe("findUvLock", () => {
	test("finds the lock in the function's directory", async () => {
		tree({ ".git": null, "api/pyproject.toml": "", "api/uv.lock": "" });
		await expect(
			findUvLock({ slug: "api", source: join(root, "api") }),
		).resolves.toBe(join(root, "api/uv.lock"));
	});

	test.skipIf(process.platform === "win32")(
		"looks above a symlinked source's real directory",
		async () => {
			tree({
				".git": null,
				"python/uv.lock": "",
				"python/functions/api/pyproject.toml": "",
			});
			symlinkSync(join(root, "python/functions/api"), join(root, "api"));
			const found = await findUvLock({
				slug: "api",
				source: join(root, "api"),
			});
			expect(found.endsWith(join("python", "uv.lock"))).toBe(true);
		},
	);

	test("finds a workspace root's lock above the function", async () => {
		tree({
			".git": null,
			"pyproject.toml":
				"[tool.uv.workspace]\nmembers = ['functions/*']\n",
			"uv.lock": "",
			"functions/api/pyproject.toml": "",
		});
		await expect(
			findUvLock({ slug: "api", source: join(root, "functions/api") }),
		).resolves.toBe(join(root, "uv.lock"));
	});

	test("the nearest lock wins", async () => {
		tree({
			".git": null,
			"uv.lock": "",
			"functions/uv.lock": "",
			"functions/api/pyproject.toml": "",
		});
		await expect(
			findUvLock({ slug: "api", source: join(root, "functions/api") }),
		).resolves.toBe(join(root, "functions/uv.lock"));
	});

	test("stops at the repository root and says to run uv lock", async () => {
		// A lock above the repository belongs to something else.
		tree({
			"uv.lock": "",
			"repo/.git": null,
			"repo/api/pyproject.toml": "",
		});
		const error = await rejection(
			findUvLock({ slug: "api", source: join(root, "repo/api") }),
		);
		expect(error.message).toContain('Function "api": no uv.lock in');
		expect(error.message).toContain(join(root, "repo"));
		expect(error.message).toContain("Run `uv lock`");
		expect(error.message).toContain("never writes it");
	});

	test("a .git file (a worktree) is a repository root too", async () => {
		tree({
			"uv.lock": "",
			"repo/.git": "gitdir: elsewhere\n",
			"repo/api/x": "",
		});
		await rejection(
			findUvLock({ slug: "api", source: join(root, "repo/api") }),
		);
	});

	test("a directory named uv.lock doesn't count", async () => {
		tree({ ".git": null, "api/uv.lock": null, "uv.lock": "" });
		await expect(
			findUvLock({ slug: "api", source: join(root, "api") }),
		).resolves.toBe(join(root, "uv.lock"));
	});

	test("a symlinked lock counts", async () => {
		tree({ ".git": null, "real.lock": "", "api/pyproject.toml": "" });
		symlinkSync(join(root, "real.lock"), join(root, "api/uv.lock"));
		await expect(
			findUvLock({ slug: "api", source: join(root, "api") }),
		).resolves.toBe(join(root, "api/uv.lock"));
	});
});

describe("assertRuntimeUnchanged", () => {
	test("allows a new function and an unchanged runtime", () => {
		expect(() =>
			assertRuntimeUnchanged({
				slug: "api",
				deployed: undefined,
				local: "python314",
			}),
		).not.toThrow();
		expect(() =>
			assertRuntimeUnchanged({
				slug: "api",
				deployed: "python314",
				local: "python314",
			}),
		).not.toThrow();
	});

	test("refuses a change and says changing language needs a new function", () => {
		let error: unknown;
		try {
			assertRuntimeUnchanged({
				slug: "api",
				deployed: "nodejs24",
				local: "python314",
			});
		} catch (err) {
			error = err;
		}
		expect(isPlatformError(error)).toBe(true);
		const message = (error as Error).message;
		expect(message).toContain(
			'Function "api" is deployed as nodejs24, but neon.ts now makes it python314',
		);
		expect(message).toContain("add it under a new key in neon.ts");
	});
});
