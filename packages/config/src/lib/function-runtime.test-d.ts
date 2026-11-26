import { describe, expectTypeOf, test } from "vitest";
import { defineConfig } from "./define-config.js";
import type {
	FunctionDef,
	FunctionRuntime,
	NodeFunctionDef,
	PythonFunctionDef,
} from "./types.js";

// Type-level counterpart of the runtime checks in function-runtime.test.ts: the same
// definitions the schema accepts type-check, and the ones it rejects don't. Run via
// `pnpm --filter @neon/config test:types`, and enforced by `tsc --noEmit` in the build.

describe("function runtimes (types)", () => {
	test("the runtimes are nodejs24 and python314", () => {
		expectTypeOf<FunctionRuntime>().toEqualTypeOf<
			"nodejs24" | "python314"
		>();
		expectTypeOf<FunctionDef>().toEqualTypeOf<
			NodeFunctionDef | PythonFunctionDef
		>();
	});

	test("accepts every valid form", () => {
		defineConfig({
			functions: {
				plain: { name: "Plain", source: "./plain" },
				node: {
					name: "Node",
					source: "./node",
					runtime: "nodejs24",
					bundler: "none",
				},
				esbuild: {
					name: "Esbuild",
					source: "./e.ts",
					externalPackages: ["sharp"],
				},
				python: {
					name: "Python",
					source: "./api",
					runtime: "python314",
					entrypoint: "mysite.asgi:application",
					build: "npm run build",
				},
				minimal: {
					name: "Minimal",
					source: "./api",
					runtime: "python314",
					entrypoint: "main:app",
				},
			},
		});
	});

	test("rejects Node options on a python314 function", () => {
		defineConfig({
			functions: {
				api: {
					name: "API",
					source: "./api",
					runtime: "python314",
					entrypoint: "main:app",
					// @ts-expect-error bundler is for Node functions
					bundler: "none",
				},
			},
		});
		defineConfig({
			functions: {
				// @ts-expect-error externalPackages is for Node functions
				api: {
					name: "API",
					source: "./api",
					runtime: "python314",
					entrypoint: "main:app",
					externalPackages: ["x"],
				},
			},
		});
	});

	test("rejects Python options on a nodejs24 function", () => {
		defineConfig({
			functions: {
				// @ts-expect-error entrypoint is for Python functions
				api: {
					name: "API",
					source: "./api",
					runtime: "nodejs24",
					entrypoint: "main:app",
				},
			},
		});
		defineConfig({
			functions: {
				// @ts-expect-error build is Python-only for now
				api: {
					name: "API",
					source: "./api",
					runtime: "nodejs24",
					build: "make",
				},
			},
		});
	});

	test("a python314 function names its entrypoint", () => {
		defineConfig({
			functions: {
				// @ts-expect-error entrypoint is required
				api: { name: "API", source: "./api", runtime: "python314" },
			},
		});
	});

	test("rejects Python options without runtime: python314", () => {
		defineConfig({
			functions: {
				// @ts-expect-error without a runtime the function is Node
				api: { name: "API", source: "./api", entrypoint: "main:app" },
			},
		});
	});

	test("a branch's runtime is one of the runtimes", () => {
		defineConfig({
			functions: {
				api: {
					name: "API",
					source: "./api",
					runtime: "python314",
					entrypoint: "main:app",
				},
			},
			branch: () => ({ functions: { api: { runtime: "python314" } } }),
		});
		defineConfig({
			functions: { api: { name: "API", source: "./api" } },
			// @ts-expect-error not a runtime
			branch: () => ({ functions: { api: { runtime: "python313" } } }),
		});
	});
});
