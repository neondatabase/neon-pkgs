import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	findConfigFunctionBySource,
	resolveFunctionsFromConfig,
} from "./functions.js";

/**
 * Write a neon.ts and the function source files it references into a temp dir, so
 * resolveFunctionsFromConfig (which loads + resolves the policy and checks each source
 * exists on disk) runs against a realistic layout.
 */
const writeWorkspace = (
	cwd: string,
	neonTs: string,
	sources: string[],
): void => {
	writeFileSync(join(cwd, "neon.ts"), neonTs);
	for (const rel of sources) {
		writeFileSync(
			join(cwd, rel),
			'export default { fetch: () => new Response("ok") };\n',
		);
	}
};

describe("resolveFunctionsFromConfig", () => {
	let cwd: string;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-dev-fns-"));
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("returns null when there is no neon.ts", async () => {
		await expect(resolveFunctionsFromConfig(cwd)).resolves.toBeNull();
	});

	it("leaves a python314 function out rather than serving it as Node", async () => {
		writeWorkspace(
			cwd,
			`export default {
        functions: {
          api: { name: 'API', source: './api', runtime: 'python314', entrypoint: 'main:app' },
        },
      };\n`,
			[],
		);
		mkdirSync(join(cwd, "api"));
		// Nothing left to serve; neon dev itself then says neon.ts has no functions.
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions).toEqual([]);
	});

	it("leaves a python314 function out and serves the Node ones beside it", async () => {
		writeWorkspace(
			cwd,
			`export default {
        functions: {
          api: { name: 'API', source: './api', runtime: 'python314', entrypoint: 'main:app' },
          hello: { name: 'Hello', source: './hello.ts' },
        },
      };\n`,
			[],
		);
		mkdirSync(join(cwd, "api"));
		writeFileSync(
			join(cwd, "hello.ts"),
			"export default () => new Response('hi');\n",
		);
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions.map((fn) => fn.slug)).toEqual(["hello"]);
	});

	it("doesn't require the env of a python314 function it leaves out", async () => {
		writeWorkspace(
			cwd,
			`export default {
        functions: {
          api: {
            name: 'API', source: './api', runtime: 'python314', entrypoint: 'main:app',
            env: { API_KEY: { value: process.env.NEON_TEST_UNSET_KEY, required: true } },
          },
          hello: { name: 'Hello', source: './hello.ts' },
        },
      };\n`,
			[],
		);
		mkdirSync(join(cwd, "api"));
		writeFileSync(
			join(cwd, "hello.ts"),
			"export default () => new Response('hi');\n",
		);
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions.map((fn) => fn.slug)).toEqual(["hello"]);
	});

	it("doesn't call allowedOrigins, which would get a made-up branch", async () => {
		writeWorkspace(
			cwd,
			`export default {
        functions: { hello: { name: 'Hello', source: './hello.ts' } },
        preview: { realtime: { allowedOrigins: (branch) => { throw new Error(branch.name); } } },
      };\n`,
			["hello.ts"],
		);
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions.map((fn) => fn.slug)).toEqual(["hello"]);
		await expect(
			findConfigFunctionBySource(cwd, join(cwd, "hello.ts")),
		).resolves.toMatchObject({ slug: "hello" });
	});

	it("returns an empty list when neon.ts declares no functions", async () => {
		writeWorkspace(cwd, "export default {};\n", []);
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions).toEqual([]);
		expect(resolved?.configPath).toBe(join(cwd, "neon.ts"));
	});

	it("mirrors externalPackages so a local bundle matches a deploy", async () => {
		writeWorkspace(
			cwd,
			`export default {
        preview: {
          functions: {
            hello: {
              name: 'Hello',
              source: './hello.ts',
              externalPackages: ['microsandbox'],
            },
            bare: { name: 'Bare', source: './bare.ts' },
          },
        },
      };\n`,
			["hello.ts", "bare.ts"],
		);

		const resolved = await resolveFunctionsFromConfig(cwd);
		const bySlug = new Map(resolved?.functions.map((f) => [f.slug, f]));
		expect(bySlug.get("hello")?.externalPackages).toEqual(["microsandbox"]);
		// Absent, not empty, when the policy does not declare it.
		expect(bySlug.get("bare")).not.toHaveProperty("externalPackages");
	});

	// Locally both forms mean the same thing — leave it unbundled — so the plan carries
	// names only. `includeFiles` governs the deployed archive, which `neon dev` never builds.
	it("flattens both entry forms to names", async () => {
		writeWorkspace(
			cwd,
			`export default {
        preview: {
          functions: {
            resize: {
              name: 'Resize',
              source: './resize.ts',
              externalPackages: ['sharp', { name: 'canvas', includeFiles: false }],
            },
            bare: { name: 'Bare', source: './bare.ts' },
          },
        },
      };\n`,
			["resize.ts", "bare.ts"],
		);

		const resolved = await resolveFunctionsFromConfig(cwd);
		const bySlug = new Map(resolved?.functions.map((f) => [f.slug, f]));
		expect(bySlug.get("resize")?.externalPackages).toEqual([
			"sharp",
			"canvas",
		]);
		// Absent, not empty, when the policy does not declare it.
		expect(bySlug.get("bare")).not.toHaveProperty("externalPackages");
	});

	it("resolves each function with an absolute source and its dev settings", async () => {
		writeWorkspace(
			cwd,
			`export default {
        preview: {
          functions: {
            hello: { name: 'Hello', source: './hello.ts', dev: { port: 8788 } },
            bare: { name: 'Bare', source: './bare.ts' },
          },
        },
      };\n`,
			["hello.ts", "bare.ts"],
		);

		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved).not.toBeNull();
		expect(resolved?.configPath).toBe(join(cwd, "neon.ts"));
		const fns = resolved?.functions;
		const bySlug = Object.fromEntries((fns ?? []).map((f) => [f.slug, f]));

		// Explicit `dev.port` is carried through.
		expect(bySlug.hello).toMatchObject({
			slug: "hello",
			name: "Hello",
			source: join(cwd, "hello.ts"),
			port: 8788,
		});
		// No `dev.port`: the supervisor searches for a free port, so none is set here.
		expect(bySlug.bare.port).toBeUndefined();
	});

	it("throws when a declared function source does not exist on disk", async () => {
		writeWorkspace(
			cwd,
			`export default {
        preview: { functions: { gone: { name: 'Gone', source: './missing.ts' } } },
      };\n`,
			[],
		);
		await expect(resolveFunctionsFromConfig(cwd)).rejects.toThrow(
			/source that does not exist/,
		);
	});

	it("carries per-function env through", async () => {
		writeWorkspace(
			cwd,
			`export default {
        preview: {
          functions: {
            e: { name: 'E', source: './e.ts', env: { FOO: 'bar' } },
          },
        },
      };\n`,
			["e.ts"],
		);
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions[0].env).toEqual({ FOO: "bar" });
	});

	it("mirrors a none bundler and accepts a directory source", async () => {
		mkdirSync(join(cwd, "build-output"), { recursive: true });
		writeFileSync(
			join(cwd, "build-output", "index.mjs"),
			'export default { fetch: () => new Response("ok") };\n',
		);
		writeFileSync(
			join(cwd, "neon.ts"),
			`export default {
        preview: {
          functions: {
            app: {
              name: 'App',
              source: './build-output',
              bundler: 'none',
            },
          },
        },
      };\n`,
		);

		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions[0]).toMatchObject({
			slug: "app",
			source: join(cwd, "build-output"),
			bundler: "none",
		});
	});

	it("omits bundler for the esbuild default so the common path is unchanged", async () => {
		writeWorkspace(
			cwd,
			`export default {
        preview: { functions: { hello: { name: 'Hello', source: './hello.ts' } } },
      };\n`,
			["hello.ts"],
		);
		const resolved = await resolveFunctionsFromConfig(cwd);
		expect(resolved?.functions[0]).not.toHaveProperty("bundler");
	});

	it("throws when a declared function env value is unset", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_DEV_TEST";
		delete process.env[key];
		writeWorkspace(
			cwd,
			`export default {
        preview: {
          functions: {
            hello: {
              name: 'Hello',
              source: './hello.ts',
              env: { SECRET: process.env.${key} },
            },
          },
        },
      };\n`,
			["hello.ts"],
		);
		await expect(resolveFunctionsFromConfig(cwd)).rejects.toThrow(
			/is undefined/,
		);
		delete process.env[key];
	});

	describe("declared env", () => {
		const TOKEN = "NEON_PKGS_DEV_DECLARED_TOKEN";
		const DSN = "NEON_PKGS_DEV_DECLARED_DSN";
		const OTHER = "NEON_PKGS_DEV_DECLARED_OTHER";
		const policy = `export default {
      functions: {
        alpha: {
          name: 'Alpha',
          source: './alpha.ts',
          env: {
            ${TOKEN}: { value: process.env.${TOKEN}, required: true },
            ${DSN}: { value: process.env.${DSN}, required: 'default-branch' },
            RATE: { value: process.env.NEON_PKGS_DEV_DECLARED_RATE ?? '1', required: true },
            KEPT: { value: process.env.NEON_PKGS_DEV_DECLARED_KEPT, required: false, onUndefined: 'skip' },
            LOG_LEVEL: 'info',
          },
        },
        beta: { name: 'Beta', source: './beta.ts', env: { ${OTHER}: { value: process.env.${OTHER}, required: true } } },
      },
    };\n`;

		afterEach(() => {
			for (const key of [TOKEN, DSN, OTHER]) delete process.env[key];
		});

		it("resolves values, and runs without a default-branch variable", async () => {
			writeWorkspace(cwd, policy, ["alpha.ts", "beta.ts"]);
			process.env[TOKEN] = "t";
			process.env[OTHER] = "o";
			process.env[DSN] = "";
			const resolved = await resolveFunctionsFromConfig(cwd);
			expect(resolved?.functions[0].env).toEqual({
				LOG_LEVEL: "info",
				[TOKEN]: "t",
				RATE: "1",
			});
			// KEPT is "skip", so neon dev leaves whatever the shell has.
			expect(resolved?.functions[0].unsetEnv).toEqual([DSN]);
		});

		it("fails naming every unset required variable", async () => {
			writeWorkspace(cwd, policy, ["alpha.ts", "beta.ts"]);
			await expect(resolveFunctionsFromConfig(cwd)).rejects.toThrow(
				new RegExp(
					`"${TOKEN}" for function "alpha"[\\s\\S]*"${OTHER}" for function "beta"`,
				),
			);
		});

		it("--source requires only the served function's variables", async () => {
			writeWorkspace(cwd, policy, ["alpha.ts", "beta.ts"]);
			process.env[TOKEN] = "t";
			const match = await findConfigFunctionBySource(
				cwd,
				join(cwd, "alpha.ts"),
			);
			expect(match?.declaredEnv).toEqual({ [TOKEN]: "t", RATE: "1" });
			await expect(
				findConfigFunctionBySource(cwd, join(cwd, "beta.ts")),
			).rejects.toThrow(
				`"${OTHER}" for function "beta" is required and unset`,
			);
		});
	});
});
