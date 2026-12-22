import { describe, expect, test } from "vitest";
import { defineConfig, resolveConfig } from "./define-config.js";
import { DEFAULT_PYTHON_ENTRYPOINT } from "./function-entries.js";
import { configInputSchema, formatZodIssues } from "./schema.js";
import type { Config, FunctionDef } from "./types.js";

/** The issues `defineConfig`'s schema reports for one function definition. */
const issuesFor = (def: Record<string, unknown>): string[] => {
	const result = configInputSchema.safeParse({ functions: { api: def } });
	return result.success ? [] : formatZodIssues(result.error);
};

const base = { name: "API", source: "./api" };

describe("a function's runtime, entrypoint and build", () => {
	test.each([
		["no runtime", {}],
		["nodejs24", { runtime: "nodejs24" }],
		[
			"python314 without an entrypoint (main:app)",
			{ runtime: "python314" },
		],
		[
			"python314 with an entrypoint",
			{ runtime: "python314", entrypoint: "main:app" },
		],
		[
			"python314 with entrypoint and build",
			{
				runtime: "python314",
				entrypoint: "mysite.asgi:application",
				build: "python manage.py collectstatic --noinput",
			},
		],
		[
			"nodejs24 with Node options",
			{
				runtime: "nodejs24",
				bundler: "esbuild",
				externalPackages: ["sharp"],
			},
		],
	])("accepts %s", (_case, extra) => {
		expect(issuesFor({ ...base, ...extra })).toEqual([]);
	});

	test("rejects an unknown runtime", () => {
		expect(
			issuesFor({ ...base, runtime: "python313" }).join("\n"),
		).toContain("functions.api.runtime");
	});

	test.each([
		"bundler",
		"externalPackages",
	])("rejects %s on a python314 function", (key) => {
		const value = key === "bundler" ? "esbuild" : ["sharp"];
		expect(
			issuesFor({
				...base,
				runtime: "python314",
				entrypoint: "main:app",
				[key]: value,
			}),
		).toEqual([
			`functions.api.${key}: ${key} only applies to Node functions, which esbuild bundles. Remove it from this python314 function`,
		]);
	});

	test.each([
		"entrypoint",
		"build",
	])("rejects %s on a nodejs24 function", (key) => {
		const value = key === "entrypoint" ? "main:app" : "npm run build";
		expect(
			issuesFor({ ...base, runtime: "nodejs24", [key]: value }),
		).toEqual([
			`functions.api.${key}: ${key} only applies to Python functions, but this function's runtime is nodejs24`,
		]);
	});

	test("rejects Python options without runtime: python314, since that function is Node", () => {
		expect(
			issuesFor({ ...base, entrypoint: "main:app", build: "make" }),
		).toEqual([
			'functions.api.entrypoint: entrypoint only applies to Python functions. Set runtime: "python314" on this function, or remove entrypoint',
			'functions.api.build: build only applies to Python functions. Set runtime: "python314" on this function, or remove build',
		]);
	});

	test.each([
		"main",
		"main:",
		":app",
		"main:app:x",
		"my-app:app",
		"main:class",
		"a..b:app",
		"main:app()",
		" main:app",
	])("rejects the entrypoint %j, which isn't module:attr", (entrypoint) => {
		expect(
			issuesFor({ ...base, runtime: "python314", entrypoint }).join("\n"),
		).toContain(
			'entrypoint must be module:attr, for example "main:app" or "mysite.asgi:application"',
		);
	});

	test.each(["", "   "])("rejects the build command %j", (build) => {
		expect(
			issuesFor({
				...base,
				runtime: "python314",
				entrypoint: "main:app",
				build,
			}),
		).toEqual([
			"functions.api.build: build must be a non-empty shell command",
		]);
	});
});

describe("resolving a function's runtime", () => {
	const resolve = (def: FunctionDef, branch?: Config["branch"]) => {
		const config = defineConfig({
			functions: { api: def },
			...(branch ? { branch } : {}),
		} as Parameters<typeof defineConfig>[0]);
		return resolveConfig(config, { name: "main", exists: true }).preview
			?.functions?.[0];
	};

	test("keeps a static python314 runtime, entrypoint and build", () => {
		expect(
			resolve({
				...base,
				runtime: "python314",
				entrypoint: "main:app",
				build: "make",
			}),
		).toMatchObject({
			runtime: "python314",
			entrypoint: "main:app",
			build: "make",
		});
	});

	test("a python314 function without an entrypoint runs main:app, and never a search", () => {
		const fn = resolve({ ...base, runtime: "python314" });
		expect(fn).toMatchObject({
			runtime: "python314",
			entrypoint: "main:app",
		});
		expect(fn?.entrypoint).toBe(DEFAULT_PYTHON_ENTRYPOINT);
		expect(fn).not.toHaveProperty("build");
	});

	test("defaults to nodejs24 and leaves entrypoint and build out", () => {
		const fn = resolve({ ...base });
		expect(fn?.runtime).toBe("nodejs24");
		expect(fn).not.toHaveProperty("entrypoint");
		expect(fn).not.toHaveProperty("build");
	});

	test("a branch may restate the function's runtime", () => {
		expect(
			resolve(
				{ ...base, runtime: "python314", entrypoint: "main:app" },
				() => ({
					functions: { api: { runtime: "python314" } },
				}),
			),
		).toMatchObject({ runtime: "python314" });
		expect(
			resolve({ ...base }, () => ({
				functions: { api: { runtime: "nodejs24" } },
			})),
		).toMatchObject({ runtime: "nodejs24" });
	});

	test("a branch can't change a static runtime", () => {
		expect(() =>
			resolve(
				{ ...base, runtime: "python314", entrypoint: "main:app" },
				() => ({
					functions: { api: { runtime: "nodejs24" } },
				}),
			),
		).toThrow(
			'functions.api.runtime: the branch closure sets "nodejs24" for branch "main", but the function\'s runtime is "python314". A branch can\'t change a function\'s runtime',
		);
	});

	test("a branch can't make a function Python", () => {
		expect(() =>
			resolve({ ...base }, () => ({
				functions: { api: { runtime: "python314" } },
			})),
		).toThrow('Set runtime: "python314" on the function itself');
	});
});
