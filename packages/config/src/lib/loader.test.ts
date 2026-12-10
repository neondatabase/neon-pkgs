import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { loadConfigFromFile, ownNeonConfigModules } from "./loader.js";
import { makeTempRepo } from "./test-utils.js";

const PLATFORM_SRC = new URL("../v1.ts", import.meta.url).pathname;

describe("loadConfigFromFile", () => {
	// jiti transpiles the temp `neon.ts` on first import; under CI's `--coverage`
	// instrumentation that cold transpile can take >5s, so give this test a generous
	// timeout (the default 5s flakes in CI even though it runs in ~250ms locally).
	test("loads a neon.ts branch policy", async () => {
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}"; export default defineConfig({ auth: true, branch: (branch) => ({ parent: branch.name === "main" ? undefined : "main" }) });`,
		});
		try {
			const { config, resolvedPath } = await loadConfigFromFile({
				cwd: repo.root,
			});
			expect(resolvedPath.endsWith("neon.ts")).toBe(true);
			expect(config.auth).toBe(true);
			expect(config.branch?.({ name: "dev", exists: false })).toEqual({
				parent: "main",
			});
		} finally {
			repo.cleanup();
		}
	}, 30_000);

	test("fails when config is missing", async () => {
		const repo = makeTempRepo({ "package.json": "{}" });
		try {
			await expect(
				loadConfigFromFile({ cwd: repo.root }),
			).rejects.toThrow("Could not find");
		} finally {
			repo.cleanup();
		}
	});

	// A config the user got *wrong* (here: a hyphenated function slug) is rejected by
	// `defineConfig` at module-eval time. The loader must surface that validation error
	// verbatim — with the exact field + rule — and must NOT bury it under the generic
	// "this is usually a TypeScript syntax error" hint, which sent users debugging the
	// wrong thing. This crosses the jiti module boundary, so it also exercises the
	// structural (non-`instanceof`) PlatformError detection.
	test("surfaces a config validation error instead of the generic eval hint", async () => {
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}"; export default defineConfig({ preview: { functions: { "hello-world": { name: "hello", source: "src/index.ts" } } } });`,
		});
		try {
			const error = await loadConfigFromFile({ cwd: repo.root }).then(
				() => {
					throw new Error("expected loadConfigFromFile to reject");
				},
				(err: unknown) => err,
			);
			const message =
				error instanceof Error ? error.message : String(error);
			expect(message).toContain("Invalid Neon config");
			expect(message).toContain("preview.functions.hello-world");
			expect(message).toContain(
				"function slug must be 1-20 lowercase letters and digits (no hyphens or other characters)",
			);
			// The misleading catch-all hint must be gone for validation errors.
			expect(message).not.toContain(
				"This is usually a TypeScript syntax error",
			);
			expect(message).not.toContain("Failed to evaluate");
		} finally {
			repo.cleanup();
		}
	}, 30_000);

	// The generic hint is still the right call for *genuine* evaluation failures: a
	// runtime exception thrown while the module is being imported is not a config the
	// validator can describe, so we keep pointing the user at "run it with tsx".
	test("keeps the generic eval hint for a real runtime error in the config", async () => {
		const repo = makeTempRepo({
			"neon.ts": `throw new Error("kaboom from neon.ts");`,
		});
		try {
			const error = await loadConfigFromFile({ cwd: repo.root }).then(
				() => {
					throw new Error("expected loadConfigFromFile to reject");
				},
				(err: unknown) => err,
			);
			const message =
				error instanceof Error ? error.message : String(error);
			expect(message).toContain("Failed to evaluate");
			expect(message).toContain("kaboom from neon.ts");
			expect(message).toContain(
				"This is usually a TypeScript syntax error",
			);
		} finally {
			repo.cleanup();
		}
	}, 30_000);

	test("unsetFunctionEnv omit drops undefined function env and keeps the rest", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_OMIT";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}";
export default defineConfig({
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { KEEP: "present", SECRET: process.env.${key} },
      },
    },
  },
});`,
		});
		try {
			const { config, omittedFunctionEnv } = await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			expect(config.preview?.functions?.hello?.env).toEqual({
				KEEP: "present",
			});
			expect(omittedFunctionEnv).toEqual(["SECRET"]);
			expect(process.env[key]).toBeUndefined();
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("unsetFunctionEnv omit works for a raw default export (loader defineConfig)", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_RAW";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `export default {
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { SECRET: process.env.${key} },
      },
    },
  },
};`,
		});
		try {
			const { config } = await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			expect(config.preview?.functions?.hello?.env).toEqual({});
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("omittedFunctionEnv names each unset key once, and is empty when every key is set", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_SHARED";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `export default {
  preview: {
    functions: {
      one: { name: "One", source: "./one.ts", env: { SHARED: process.env.${key} } },
      two: { name: "Two", source: "./two.ts", env: { SHARED: process.env.${key}, OTHER: process.env.${key}_OTHER } },
    },
  },
};`,
		});
		try {
			const unset = await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			expect(unset.omittedFunctionEnv).toEqual(["SHARED", "OTHER"]);

			process.env[key] = "set";
			process.env[`${key}_OTHER`] = "set";
			const set = await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			expect(set.omittedFunctionEnv).toEqual([]);
		} finally {
			delete process.env[key];
			delete process.env[`${key}_OTHER`];
			repo.cleanup();
		}
	}, 30_000);

	test("unsetFunctionEnv omit works for neon.js", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_JS";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.js": `export default {
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { SECRET: process.env.${key} },
      },
    },
  },
};
`,
		});
		try {
			const { config } = await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			expect(config.preview?.functions?.hello?.env).toEqual({});
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("unsetFunctionEnv defaults to error", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_STRICT";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}";
export default defineConfig({
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { SECRET: process.env.${key} },
      },
    },
  },
});`,
		});
		try {
			await expect(
				loadConfigFromFile({ cwd: repo.root }),
			).rejects.toThrow(/is undefined/);
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("unsetFunctionEnv omit still rejects a bad function slug", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_SLUG";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}";
export default defineConfig({
  preview: {
    functions: {
      "hello-world": {
        name: "hello",
        source: "src/index.ts",
        env: { SECRET: process.env.${key} },
      },
    },
  },
});`,
		});
		try {
			await expect(
				loadConfigFromFile({
					cwd: repo.root,
					unsetFunctionEnv: "omit",
				}),
			).rejects.toThrow(/function slug must be/);
			expect(process.env[key]).toBeUndefined();
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("strict load after omit still fails on the same unset env", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_SEQ";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}";
export default defineConfig({
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { SECRET: process.env.${key} },
      },
    },
  },
});`,
		});
		try {
			await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			await expect(
				loadConfigFromFile({ cwd: repo.root }),
			).rejects.toThrow(/is undefined/);
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("unsetFunctionEnv omit drops a function env key that contains a colon", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_COLON";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}";
export default defineConfig({
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { "SECRET:VERSION": process.env.${key} },
      },
    },
  },
});`,
		});
		try {
			const { config } = await loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			expect(config.preview?.functions?.hello?.env).toEqual({});
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);

	test("a concurrent strict load still fails while omit is reloading", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_LOADER_RACE";
		delete process.env[key];
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "${PLATFORM_SRC}";
export default defineConfig({
  preview: {
    functions: {
      hello: {
        name: "Hello",
        source: "./hello.ts",
        env: { SECRET: process.env.${key} },
      },
    },
  },
});`,
		});
		try {
			const omit = loadConfigFromFile({
				cwd: repo.root,
				unsetFunctionEnv: "omit",
			});
			const strict = loadConfigFromFile({ cwd: repo.root });
			const [omitResult, strictResult] = await Promise.allSettled([
				omit,
				strict,
			]);
			expect(omitResult.status).toBe("fulfilled");
			expect(strictResult.status).toBe("rejected");
			if (strictResult.status === "rejected") {
				expect(String(strictResult.reason)).toMatch(/is undefined/);
			}
			expect(process.env[key]).toBeUndefined();
		} finally {
			delete process.env[key];
			repo.cleanup();
		}
	}, 30_000);
});

// A repository holding only Python functions has no `node_modules`, so the import at the top of
// its `neon.ts` resolves to the loader's own copy of this package.
describe("loadConfigFromFile without @neon/config installed", () => {
	const NEON_TS = `import { defineConfig } from "@neon/config/v1";
export default defineConfig({ functions: { api: { name: "API", source: "./api" } } });`;

	// pnpm runs scripts with NODE_PATH pointing at the workspace's hoisted packages, which makes
	// `@neon/config` resolvable from any directory. Drop Node's global lookup paths so a temp
	// directory really has no copy, as it would for a user.
	const nodeModule = Module as unknown as { _initPaths(): void };
	let savedNodePath: string | undefined;
	beforeEach(() => {
		savedNodePath = process.env.NODE_PATH;
		delete process.env.NODE_PATH;
		nodeModule._initPaths();
	});
	afterEach(() => {
		if (savedNodePath === undefined) delete process.env.NODE_PATH;
		else process.env.NODE_PATH = savedNodePath;
		nodeModule._initPaths();
	});

	const expectNoInstalledCopy = (root: string) => {
		expect(() =>
			createRequire(join(root, "neon.ts")).resolve("@neon/config"),
		).toThrow(/Cannot find module/);
	};

	test("loads a neon.ts that imports @neon/config/v1 from a directory holding only that file", async () => {
		const repo = makeTempRepo({ "neon.ts": NEON_TS });
		try {
			expectNoInstalledCopy(repo.root);
			const { config } = await loadConfigFromFile({ cwd: repo.root });
			expect(config.functions?.api).toEqual({
				name: "API",
				source: "./api",
			});
		} finally {
			repo.cleanup();
		}
	}, 30_000);

	test("serves the root entry point too", async () => {
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig, ErrorCode } from "@neon/config";
export default defineConfig({ auth: typeof ErrorCode.InvalidConfig === "string" });`,
		});
		try {
			expectNoInstalledCopy(repo.root);
			const { config } = await loadConfigFromFile({ cwd: repo.root });
			expect(config.auth).toBe(true);
		} finally {
			repo.cleanup();
		}
	}, 30_000);

	// Native import() can't substitute a module, so a `.mjs` config has to go through jiti.
	test("loads a neon.mjs the same way", async () => {
		const seen = "__neonConfigDefineConfigSeenByMjs";
		const repo = makeTempRepo({
			"neon.mjs": `import { defineConfig } from "@neon/config/v1";
globalThis.${seen} = defineConfig;
export default defineConfig({ functions: { api: { name: "API", source: "./api" } } });`,
		});
		const g = globalThis as Record<string, unknown>;
		try {
			expectNoInstalledCopy(repo.root);
			const { config, resolvedPath } = await loadConfigFromFile({
				cwd: repo.root,
			});
			expect(resolvedPath.endsWith("neon.mjs")).toBe(true);
			expect(config.functions?.api?.source).toBe("./api");
			// The test runner can resolve the import on its own, so check the config got the
			// loader's own module rather than just that it loaded.
			const own = await import("../v1.js");
			expect(g[seen]).toBe(own.defineConfig);
		} finally {
			delete g[seen];
			repo.cleanup();
		}
	}, 30_000);

	// pnpm's bin shims set NODE_PATH for every command they start, so a CLI run through pnpm
	// can require.resolve a copy from any directory. An ES module's import never looks there.
	test("ignores a copy that only NODE_PATH reaches", async () => {
		const seen = "__neonConfigDefineConfigSeenWithNodePath";
		const marker = "__neonConfigLoadedFromNodePath";
		const repo = makeTempRepo({
			"neon.mjs": `import { defineConfig } from "@neon/config/v1";
globalThis.${seen} = defineConfig;
export default defineConfig({ functions: { api: { name: "API", source: "./api" } } });`,
		});
		const nodePath = makeTempRepo({
			"@neon/config/package.json": JSON.stringify({
				name: "@neon/config",
				type: "module",
				exports: { ".": "./index.js", "./v1": "./v1.js" },
			}),
			"@neon/config/index.js": "export {};",
			"@neon/config/v1.js": `export function defineConfig(config) {
  globalThis.${marker} = true;
  return config;
}`,
		});
		const g = globalThis as Record<string, unknown>;
		process.env.NODE_PATH = nodePath.root;
		nodeModule._initPaths();
		try {
			expect(
				createRequire(join(repo.root, "neon.mjs")).resolve(
					"@neon/config",
				),
			).toMatch(/@neon[\\/]config[\\/]index\.js$/);
			const { config } = await loadConfigFromFile({ cwd: repo.root });
			expect(config.functions?.api?.source).toBe("./api");
			const own = await import("../v1.js");
			expect(g[seen]).toBe(own.defineConfig);
			expect(g[marker]).toBeUndefined();
		} finally {
			delete g[seen];
			delete g[marker];
			repo.cleanup();
			nodePath.cleanup();
		}
	}, 30_000);

	test("surfaces validation errors from the loader's own copy verbatim", async () => {
		const repo = makeTempRepo({
			"neon.ts": `import { defineConfig } from "@neon/config/v1";
export default defineConfig({ functions: { "bad-slug": { name: "x", source: "./x" } } });`,
		});
		try {
			await expect(
				loadConfigFromFile({ cwd: repo.root }),
			).rejects.toThrow(
				"function slug must be 1-20 lowercase letters and digits",
			);
		} finally {
			repo.cleanup();
		}
	}, 30_000);

	test("a project with its own @neon/config keeps using it", async () => {
		const marker = "__neonConfigLoadedFromProject";
		const repo = makeTempRepo({
			"neon.ts": NEON_TS,
			"node_modules/@neon/config/package.json": JSON.stringify({
				name: "@neon/config",
				type: "module",
				exports: { ".": "./index.js", "./v1": "./v1.js" },
			}),
			"node_modules/@neon/config/index.js": "export {};",
			"node_modules/@neon/config/v1.js": `export function defineConfig(config) {
  globalThis.${marker} = true;
  return config;
}`,
		});
		const g = globalThis as Record<string, unknown>;
		try {
			const { config } = await loadConfigFromFile({ cwd: repo.root });
			expect(g[marker]).toBe(true);
			expect(config.functions?.api?.name).toBe("API");
		} finally {
			delete g[marker];
			repo.cleanup();
		}
	}, 30_000);

	test("maps every subpath the package exports", async () => {
		const manifest = JSON.parse(
			readFileSync(
				new URL("../../package.json", import.meta.url),
				"utf8",
			),
		) as { exports: Record<string, unknown> };
		const exported = Object.keys(manifest.exports).map((subpath) =>
			subpath === "."
				? "@neon/config"
				: `@neon/config/${subpath.slice(2)}`,
		);
		const served = await ownNeonConfigModules();
		expect(Object.keys(served).sort()).toEqual(exported.sort());
		for (const module of Object.values(served)) {
			expect(module).toHaveProperty("defineConfig");
		}
	});
});
