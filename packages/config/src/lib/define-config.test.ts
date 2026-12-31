import { describe, expect, test } from "vitest";
import {
	defineConfig,
	resolveConfig,
	resolveEnvFiles,
} from "./define-config.js";
import { ConfigValidationError } from "./errors.js";
import type {
	BranchTuning,
	BranchTuningFn,
	ServiceToggleInput,
} from "./types.js";

describe("defineConfig", () => {
	test("accepts a static policy object and freezes it", () => {
		const config = defineConfig({
			auth: { enabled: true },
			branch: (branch) => ({ protected: branch.name === "main" }),
		});
		expect(typeof config).toBe("object");
		expect(config.auth).toEqual({ enabled: true });
		expect(Object.isFrozen(config)).toBe(true);
	});

	test("rejects a function config so the old closure form is not accepted", () => {
		expect(() =>
			defineConfig(((branch: { name: string }) => ({
				parent: branch.name,
			})) as never),
		).toThrow(ConfigValidationError);
	});

	test("rejects an unknown top-level key", () => {
		expect(() => defineConfig({ project: { name: "x" } } as never)).toThrow(
			ConfigValidationError,
		);
	});

	test("points a top-level realtime key at preview.realtime", () => {
		let caught: unknown;
		try {
			defineConfig({ realtime: true } as never);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigValidationError);
		if (!(caught instanceof ConfigValidationError)) throw caught;
		expect(caught.issues).toEqual([
			'unknown key: "realtime". Realtime is in public beta and is configured under preview: `preview: { realtime: true }`',
		]);
	});

	test("adds no hint to an unknown key named after an Object.prototype member", () => {
		let caught: unknown;
		try {
			defineConfig({ constructor: true } as never);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigValidationError);
		if (!(caught instanceof ConfigValidationError)) throw caught;
		expect(caught.issues).toEqual(['unknown key: "constructor"']);
	});

	test("rejects a non-object input", () => {
		expect(() => defineConfig(null as never)).toThrow(
			ConfigValidationError,
		);
		expect(() => defineConfig(42 as never)).toThrow(ConfigValidationError);
	});

	test("rejects a `branch` that is not a function", () => {
		expect(() => defineConfig({ branch: {} as never })).toThrow(
			ConfigValidationError,
		);
	});
});

describe("defineConfig envFiles", () => {
	const issuesFor = (envFiles: unknown): string[] => {
		try {
			defineConfig({ envFiles: envFiles as never });
		} catch (error) {
			if (error instanceof ConfigValidationError)
				return [...error.issues];
			throw error;
		}
		return [];
	};

	test("keeps paths inside the neon.ts directory", () => {
		const envFiles = [
			"apps/api/.env.local",
			"./apps/web/.env.local",
			"packages/database/../database-tools/.env",
			".env",
		];
		expect(defineConfig({ envFiles }).envFiles).toEqual(envFiles);
	});

	test.each([
		[
			["/srv/app/.env"],
			'envFiles[0]: "/srv/app/.env" must be relative to neon.ts',
		],
		[
			["C:/app/.env"],
			'envFiles[0]: "C:/app/.env" must be relative to neon.ts',
		],
		[
			["apps\\api\\.env"],
			'envFiles[0]: "apps\\\\api\\\\.env" must use forward slashes',
		],
		[
			["../shared/.env"],
			'envFiles[0]: "../shared/.env" leaves the directory that holds neon.ts; list paths inside it',
		],
		[
			["apps/../../.env"],
			'envFiles[0]: "apps/../../.env" leaves the directory that holds neon.ts; list paths inside it',
		],
		[["apps/"], 'envFiles[0]: "apps/" must name a file, not a directory'],
		[
			["apps/.."],
			'envFiles[0]: "apps/.." must name a file, not a directory',
		],
		[[" "], "envFiles[0]: must be a file path"],
		[
			["apps/web/.env", "./apps/web//.env"],
			'envFiles[1]: "./apps/web//.env" names the same file as envFiles[0]',
		],
		[
			[],
			"envFiles: must list at least one file; remove envFiles to use the default",
		],
	])("rejects %j", (envFiles, issue) => {
		expect(issuesFor(envFiles)).toEqual([issue]);
	});

	test("rejects a value that is neither a list of paths nor a function", () => {
		expect(issuesFor(".env.local")).toEqual([
			"envFiles: must be an array of file paths, or a function of the branch that returns one",
		]);
		expect(issuesFor([42])).toEqual([
			"envFiles[0]: Invalid input: expected string, received number",
		]);
	});
});

describe("resolveEnvFiles", () => {
	const main = {
		name: "main",
		id: "br-main",
		exists: true,
		isDefault: true,
		isProtected: true,
	};
	const preview = { name: "preview/pr-7", id: "br-pr-7", exists: true };

	test("returns a static list for every branch, and undefined without envFiles", () => {
		const envFiles = ["apps/web/.env.local", "apps/api/.env"];
		expect(resolveEnvFiles(defineConfig({ envFiles }), preview)).toEqual(
			envFiles,
		);
		expect(resolveEnvFiles(defineConfig({}), main)).toBeUndefined();
	});

	test("calls the function form with a frozen copy of the branch being pulled", () => {
		const seen: unknown[] = [];
		const config = defineConfig({
			envFiles: (branch) => {
				seen.push(branch);
				return branch.isProtected
					? ["apps/web/.env.local"]
					: ["apps/web/.env.local", "packages/database/.env"];
			},
		});
		expect(resolveEnvFiles(config, main)).toEqual(["apps/web/.env.local"]);
		expect(resolveEnvFiles(config, preview)).toEqual([
			"apps/web/.env.local",
			"packages/database/.env",
		]);
		expect(seen).toEqual([main, preview]);
		expect(seen.every(Object.isFrozen)).toBe(true);
		expect(seen[0]).not.toBe(main);
	});

	test("validates the returned list like a static one, naming the branch", () => {
		const config = defineConfig({
			envFiles: (branch) => (branch.isDefault ? ["../.env"] : []),
		});
		expect(() => resolveEnvFiles(config, main)).toThrow(
			'envFiles[0] for branch "main": "../.env" leaves the directory that holds neon.ts; list paths inside it',
		);
		expect(() => resolveEnvFiles(config, preview)).toThrow(
			'envFiles for branch "preview/pr-7": must return at least one file',
		);
	});

	test("rejects a returned value that is not a list, naming the branch", () => {
		const config = defineConfig({
			envFiles: () => "apps/web/.env.local" as never,
		});
		expect(() => resolveEnvFiles(config, main)).toThrow(
			'envFiles for branch "main": must be an array of file paths',
		);
	});

	test("reports a function that throws with the branch name", () => {
		const config = defineConfig({
			envFiles: () => {
				throw new Error("no file for this branch");
			},
		});
		expect(() => resolveEnvFiles(config, main)).toThrow(
			/envFiles threw while evaluating branch "main"\.\n {2}- no file for this branch/,
		);
	});
});

describe("preview.realtime.allowedOrigins as a function", () => {
	const main = {
		name: "main",
		id: "br-main",
		exists: true,
		isDefault: true,
		isProtected: true,
	};
	const preview = {
		name: "preview/pr-7",
		id: "br-pr-7",
		exists: true,
		parentId: "br-main",
		isDefault: false,
		isProtected: false,
	};
	const returning = (value: unknown) =>
		defineConfig({
			preview: { realtime: { allowedOrigins: () => value as never } },
		});

	test("resolves to a plain array from a frozen copy of the branch", () => {
		const seen: unknown[] = [];
		const production = ["https://app.example.com"];
		const config = defineConfig({
			preview: {
				realtime: {
					allowedOrigins: (branch) => {
						seen.push(branch);
						return branch.isDefault ? production : ["*"];
					},
				},
			},
		});
		expect(seen).toEqual([]);

		const resolved = resolveConfig(config, main);
		expect(resolved.realtimePolicy).toBe("enabled");
		expect(resolved.realtime).toEqual({
			allowedOrigins: ["https://app.example.com"],
		});
		expect(resolved.realtime?.allowedOrigins).not.toBe(production);
		expect(resolveConfig(config, preview).realtime).toEqual({
			allowedOrigins: ["*"],
		});
		expect(seen).toEqual([main, preview]);
		expect(seen.every(Object.isFrozen)).toBe(true);
		expect(seen[0]).not.toBe(main);
	});

	test("accepts an empty list, like the static form", () => {
		expect(resolveConfig(returning([]), main).realtime).toEqual({
			allowedOrigins: [],
		});
	});

	test.each([
		[
			["https://app.example.com/path"],
			'preview.realtime.allowedOrigins[0] for branch "main": expected "*" or an http(s) origin with no path, query, or fragment',
		],
		[
			["*", "https://app.example.com"],
			'preview.realtime.allowedOrigins for branch "main": "*" cannot be combined with other allowed origins',
		],
		[
			Array(17).fill("https://app.example.com"),
			'preview.realtime.allowedOrigins for branch "main": Too big: expected array to have <=16 items',
		],
		[
			["https://app.example.com", undefined],
			'preview.realtime.allowedOrigins[1] for branch "main": Invalid input: expected string, received undefined',
		],
		[
			undefined,
			'preview.realtime.allowedOrigins for branch "main": the function must return an array of origins, such as ["https://app.example.com"], got undefined',
		],
		[
			"https://app.example.com",
			'preview.realtime.allowedOrigins for branch "main": the function must return an array of origins, such as ["https://app.example.com"], got a string',
		],
		[
			null,
			'preview.realtime.allowedOrigins for branch "main": the function must return an array of origins, such as ["https://app.example.com"], got null',
		],
	])("rejects a returned %j, naming the branch", (value, issue) => {
		try {
			resolveConfig(returning(value), main);
		} catch (err) {
			expect(err).toBeInstanceOf(ConfigValidationError);
			expect((err as ConfigValidationError).issues).toEqual([issue]);
			return;
		}
		throw new Error("expected the returned value to be rejected");
	});

	test("rejects an async function, also one that rejects", async () => {
		const unhandled: unknown[] = [];
		const listener = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", listener);
		try {
			for (const value of [
				Promise.resolve(["*"]),
				Promise.reject(new Error("lookup failed")),
			]) {
				expect(() => resolveConfig(returning(value), main)).toThrow(
					'preview.realtime.allowedOrigins for branch "main": the function must return an array of origins, such as ["https://app.example.com"], got a Promise. It can\'t be async',
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", listener);
		}
	});

	test("reports a function that throws with the branch name", () => {
		const config = defineConfig({
			preview: {
				realtime: {
					allowedOrigins: () => {
						throw new Error("no origin for this branch");
					},
				},
			},
		});
		expect(() => resolveConfig(config, preview)).toThrow(
			/preview\.realtime\.allowedOrigins threw while evaluating branch "preview\/pr-7"\.\n {2}- no origin for this branch/,
		);
	});
});

describe("resolveConfig", () => {
	test("records a 4-12 CU always-on compute on the branch", () => {
		const config = defineConfig({
			branch: () => ({
				postgres: {
					computeSettings: {
						autoscalingLimitMinCu: 4,
						autoscalingLimitMaxCu: 12,
						suspendTimeout: false,
					},
				},
			}),
		});
		expect(
			resolveConfig(config, { name: "main", exists: true }).postgres,
		).toEqual({
			computeSettings: {
				autoscalingLimitMinCu: 4,
				autoscalingLimitMaxCu: 12,
				suspendTimeout: false,
			},
		});
	});

	test("normalizes static services and branch tuning", () => {
		const config = defineConfig({
			auth: {},
			dataApi: {},
			branch: () => ({
				parent: "main",
				ttl: "1h",
				protected: true,
				postgres: { computeSettings: { autoscalingLimitMaxCu: 2 } },
			}),
		});
		const resolved = resolveConfig(config, {
			name: "dev-a",
			exists: false,
		});
		expect(resolved).toMatchObject({
			parent: "main",
			ttlSeconds: 3600,
			protected: true,
			authEnabled: true,
			dataApiEnabled: true,
			postgres: { computeSettings: { autoscalingLimitMaxCu: 2 } },
		});
	});

	test("treats boolean and explicit service false as disabled", () => {
		const config = defineConfig({
			auth: false,
			dataApi: { enabled: false },
		});
		const resolved = resolveConfig(config, {
			name: "dev-a",
			exists: false,
		});
		expect(resolved.authEnabled).toBe(false);
		expect(resolved.dataApiEnabled).toBe(false);
		expect(resolved.dataApiPolicy).toBe("disabled");
	});

	test("omits Data API when the policy does not mention it", () => {
		const config = defineConfig({});
		const resolved = resolveConfig(config, {
			name: "dev-a",
			exists: false,
		});
		expect(resolved.dataApiEnabled).toBe(false);
		expect(resolved.dataApiPolicy).toBe("omitted");
	});

	test("resolves the search toggle to enabled, disabled, or omitted", () => {
		const policy = (search?: ServiceToggleInput) =>
			resolveConfig(
				defineConfig(search === undefined ? {} : { search }),
				{
					name: "main",
					exists: true,
				},
			).searchPolicy;
		expect(policy(true)).toBe("enabled");
		expect(policy({})).toBe("enabled");
		expect(policy({ enabled: true })).toBe("enabled");
		expect(policy(false)).toBe("disabled");
		expect(policy({ enabled: false })).toBe("disabled");
		expect(policy()).toBe("omitted");
	});

	test("rejects a search value that is not a service toggle", () => {
		expect(() => defineConfig({ search: "lakebase" } as never)).toThrow(
			/search/,
		);
		expect(() =>
			defineConfig({
				search: { extensions: ["lakebase_text"] },
			} as never),
		).toThrow(/extensions/);
	});

	test("normalizes Realtime enablement, options, disablement, and omission", () => {
		expect(
			resolveConfig(defineConfig({ preview: { realtime: true } }), {
				name: "main",
				exists: true,
			}),
		).toMatchObject({ realtimePolicy: "enabled" });
		expect(
			resolveConfig(
				defineConfig({
					preview: {
						realtime: {
							allowedOrigins: ["https://app.example.com"],
						},
					},
				}),
				{ name: "main", exists: true },
			),
		).toMatchObject({
			realtimePolicy: "enabled",
			realtime: { allowedOrigins: ["https://app.example.com"] },
		});
		expect(
			resolveConfig(defineConfig({ preview: { realtime: false } }), {
				name: "main",
				exists: true,
			}),
		).toMatchObject({ realtimePolicy: "disabled" });
		expect(
			resolveConfig(defineConfig({}), { name: "main", exists: true }),
		).toMatchObject({ realtimePolicy: "omitted" });
	});

	test("treats `auth: true` as enabled", () => {
		const config = defineConfig({ auth: true });
		expect(
			resolveConfig(config, { name: "main", exists: true }).authEnabled,
		).toBe(true);
	});

	test("reports invalid branch tuning output", () => {
		const config = defineConfig({
			branch: () => ({ parent: "preview-*" }),
		});
		expect(() =>
			resolveConfig(config, { name: "dev", exists: false }),
		).toThrow(ConfigValidationError);
	});

	test("resolves preview functions with deploy defaults and buckets with private access", () => {
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: "./functions/hello-world.ts",
						env: { RESEND_API_KEY: "re_abc" },
					},
				},
				buckets: { uploads: {} },
				aiGateway: { enabled: true },
			},
		});
		const resolved = resolveConfig(config, {
			name: "preview-1",
			exists: false,
		});
		expect(resolved.preview).toEqual({
			functions: [
				{
					slug: "fn1",
					name: "Hello World",
					source: "./functions/hello-world.ts",
					env: { RESEND_API_KEY: "re_abc" },
					runtime: "nodejs24",
					bundler: "esbuild",
				},
			],
			buckets: [{ name: "uploads", access: "private" }],
			aiGatewayEnabled: true,
		});
	});

	test("resolves GA top-level functions, buckets, and aiGateway the same way", () => {
		const config = defineConfig({
			functions: {
				fn1: {
					name: "Hello World",
					source: "./functions/hello-world.ts",
					env: { RESEND_API_KEY: "re_abc" },
				},
			},
			buckets: { uploads: {} },
			aiGateway: { enabled: true },
		});
		const resolved = resolveConfig(config, {
			name: "preview-1",
			exists: false,
		});
		expect(resolved.preview).toEqual({
			functions: [
				{
					slug: "fn1",
					name: "Hello World",
					source: "./functions/hello-world.ts",
					env: { RESEND_API_KEY: "re_abc" },
					runtime: "nodejs24",
					bundler: "esbuild",
				},
			],
			buckets: [{ name: "uploads", access: "private" }],
			aiGatewayEnabled: true,
		});
	});

	test("rejects a service declared in both GA and preview homes", () => {
		expect(() =>
			defineConfig({
				functions: {
					hello: { name: "Hello", source: "./hello.ts" },
				},
				preview: {
					functions: {
						hello: { name: "Hello", source: "./hello.ts" },
					},
				},
			}),
		).toThrow(ConfigValidationError);
	});

	test("applies GA per-branch function runtime tuning", () => {
		const config = defineConfig({
			functions: {
				hello: { name: "Hello", source: "./hello.ts" },
			},
			branch: () => ({
				functions: { hello: { runtime: "nodejs24" } },
			}),
		});
		const resolved = resolveConfig(config, {
			name: "main",
			exists: true,
		});
		expect(resolved.preview?.functions[0]).toMatchObject({
			slug: "hello",
			runtime: "nodejs24",
		});
	});

	test("defaults schedule trigger functionPath and leaves enabled unset", () => {
		const config = defineConfig({
			functions: {
				fn1: {
					name: "Hello World",
					source: "./functions/hello-world.ts",
				},
			},
			triggers: {
				hourly: {
					type: "schedule",
					function: "fn1",
					cron: "0 * * * *",
				},
			},
		});
		const resolved = resolveConfig(config, {
			name: "main",
			exists: true,
		});
		expect(resolved.triggers).toEqual([
			{
				type: "schedule",
				name: "hourly",
				functionSlug: "fn1",
				cron: "0 * * * *",
				functionPath: "/",
			},
		]);
	});

	test("keeps an explicit trigger enabled: false", () => {
		const config = defineConfig({
			functions: {
				fn1: {
					name: "Hello World",
					source: "./functions/hello-world.ts",
				},
			},
			triggers: {
				hourly: {
					type: "schedule",
					function: "fn1",
					cron: "0 * * * *",
					enabled: false,
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.triggers).toMatchObject([{ enabled: false }]);
	});

	test("defaults storage_object_created trigger functionPath and leaves enabled unset", () => {
		const config = defineConfig({
			buckets: { assets: { access: "public_read" } },
			functions: {
				fn1: {
					name: "Hello World",
					source: "./functions/hello-world.ts",
				},
			},
			triggers: {
				"on-upload": {
					type: "storage_object_created",
					function: "fn1",
					bucket: "assets",
					prefix: "logos/",
				},
			},
		});
		const resolved = resolveConfig(config, {
			name: "main",
			exists: true,
		});
		expect(resolved.triggers).toEqual([
			{
				type: "storage_object_created",
				name: "on-upload",
				functionSlug: "fn1",
				bucketName: "assets",
				prefix: "logos/",
				functionPath: "/",
			},
		]);
	});

	test("resolves a bare externalPackages string to includeFiles: true", () => {
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: "./functions/hello-world.ts",
						externalPackages: ["sharp", "@mongodb-js/zstd"],
					},
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.preview?.functions).toEqual([
			{
				slug: "fn1",
				name: "Hello World",
				source: "./functions/hello-world.ts",
				env: {},
				externalPackages: [
					{ name: "sharp", includeFiles: true },
					{ name: "@mongodb-js/zstd", includeFiles: true },
				],
				runtime: "nodejs24",
				bundler: "esbuild",
			},
		]);
	});

	test("carries includeFiles: false through from the object form", () => {
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: "./hello.ts",
						externalPackages: [
							"sharp",
							{ name: "canvas", includeFiles: false },
						],
					},
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.preview?.functions[0]?.externalPackages).toEqual([
			{ name: "sharp", includeFiles: true },
			{ name: "canvas", includeFiles: false },
		]);
	});

	test("treats an explicit includeFiles: true the same as the bare string", () => {
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: "./hello.ts",
						externalPackages: [
							{ name: "sharp", includeFiles: true },
						],
					},
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.preview?.functions[0]?.externalPackages).toEqual([
			{ name: "sharp", includeFiles: true },
		]);
	});

	test("omits externalPackages entirely when the policy does not declare it", () => {
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello", source: "./hello.ts" } },
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		// Absent rather than `[]`. The bundler keys the stage-files path off there being a
		// shipping entry, and an undeclared policy must produce the archive it always did.
		expect(resolved.preview?.functions[0]).not.toHaveProperty(
			"externalPackages",
		);
	});

	test("defaults bundler to esbuild when the policy omits it", () => {
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello", source: "./hello.ts" } },
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.preview?.functions[0]?.bundler).toBe("esbuild");
	});

	test("carries a none bundler through with a directory source", () => {
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Mastra",
						source: "./.mastra/output",
						bundler: "none",
					},
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.preview?.functions[0]).toMatchObject({
			source: "./.mastra/output",
			bundler: "none",
		});
	});

	test("carries an inline function bundler through untouched", () => {
		const bundler = async () => ({ "index.mjs": new Uint8Array() });
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Custom", source: "./build", bundler },
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.preview?.functions[0]?.bundler).toBe(bundler);
	});

	test("rejects externalPackages together with a non-esbuild bundler", () => {
		expect(() =>
			defineConfig({
				preview: {
					functions: {
						fn1: {
							name: "Mastra",
							source: "./.mastra/output",
							bundler: "none",
							externalPackages: ["sharp"],
						},
					},
				},
			}),
		).toThrow(/externalPackages only applies to the "esbuild" bundler/);
	});

	test("rejects an empty externalPackages list with bundler none", () => {
		expect(() =>
			defineConfig({
				preview: {
					functions: {
						fn1: {
							name: "Mastra",
							source: "./.mastra/output",
							bundler: "none",
							externalPackages: [],
						},
					},
				},
			}),
		).toThrow(/externalPackages only applies to the "esbuild" bundler/);
	});

	test("rejects the retired zip-directory bundler name", () => {
		expect(() =>
			defineConfig({
				preview: {
					functions: {
						fn1: {
							name: "Mastra",
							source: "./.mastra/output",
							bundler: "zip-directory" as never,
						},
					},
				},
			}),
		).toThrow(/bundler must be "esbuild", "none"/);
	});

	test("copies externalPackages so mutating the policy array cannot reach the resolved config", () => {
		const externalPackages = ["microsandbox"];
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: "./hello.ts",
						externalPackages,
					},
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		externalPackages.push("mutated-after-resolve");
		expect(resolved.preview?.functions[0]?.externalPackages).toEqual([
			{ name: "microsandbox", includeFiles: true },
		]);
	});

	test("applies per-branch function runtime tuning", () => {
		const config = defineConfig({
			preview: {
				functions: {
					hello: { name: "Hello", source: "./hello.ts" },
				},
			},
			branch: () => ({
				preview: { functions: { hello: { runtime: "nodejs24" } } },
			}),
		});
		const resolved = resolveConfig(config, {
			name: "main",
			exists: true,
		});
		expect(resolved.preview?.functions[0]).toMatchObject({
			slug: "hello",
			runtime: "nodejs24",
		});
		expect(resolved.preview?.functions[0]).not.toHaveProperty("memoryMib");
	});

	test("treats aiGateway enabled:false as disabled", () => {
		const config = defineConfig({
			preview: { aiGateway: { enabled: false } },
		});
		const resolved = resolveConfig(config, {
			name: "preview-1",
			exists: false,
		});
		expect(resolved.preview?.aiGatewayEnabled).toBe(false);
	});

	test("passes a function dev block through untouched", () => {
		const config = defineConfig({
			preview: {
				functions: {
					hello: {
						name: "Hello",
						source: "./hello.ts",
						dev: { port: 8787 },
					},
				},
			},
		});
		const resolved = resolveConfig(config, {
			name: "preview-1",
			exists: false,
		});
		expect(resolved.preview?.functions[0].dev).toEqual({
			port: 8787,
		});
	});

	test("omits dev from the resolved function when not provided", () => {
		const config = defineConfig({
			preview: {
				functions: { hello: { name: "Hello", source: "./hello.ts" } },
			},
		});
		const resolved = resolveConfig(config, {
			name: "preview-1",
			exists: false,
		});
		expect(resolved.preview?.functions[0]).not.toHaveProperty("dev");
	});

	test("rejects a function env value that is undefined (e.g. unset process.env) at definition time", () => {
		// Faithful repro of the CLI scenario: a `neon.ts` writing `test: process.env.TEST`
		// with TEST unset. `neon.ts` is evaluated (not type-checked) by neonctl via jiti, so
		// the value arrives as a runtime `undefined`. The `@ts-expect-error` documents that the
		// type system *also* rejects it (the env value must be a defined string).
		const unsetEnvValue =
			process.env.NEON_PKGS_DEFINITELY_UNSET_ENV_VAR_FOR_TEST;
		let caught: unknown;
		try {
			defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							// @ts-expect-error process.env.X is `string | undefined`; here it is unset.
							env: { test: unsetEnvValue },
						},
					},
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigValidationError);
		if (!(caught instanceof ConfigValidationError)) throw caught;

		// The user-visible message is exactly what the CLI prints.
		expect(caught.message).toContain("Invalid Neon config:");
		const issue = caught.issues.join("\n");
		// Points at the exact path…
		expect(issue).toContain("preview.functions.hello.env.test");
		// …names the offending function and env key explicitly…
		expect(issue).toContain('Environment variable "test"');
		expect(issue).toContain('function "hello"');
		// …explains the likely cause + a fix…
		expect(issue).toContain("process.env");
		expect(issue).toContain(
			"`test: { value: process.env.test, required: true }`",
		);
		expect(issue).not.toContain('?? ""');
		// …and drops zod's opaque default.
		expect(issue).not.toContain(
			"Invalid input: expected string, received undefined",
		);
	});

	test("names the correct function and key when one of several env values is undefined", () => {
		// Guards the path-extraction logic: the message must identify the *specific* function
		// and key that is undefined, not the first function or a hardcoded name.
		let caught: unknown;
		try {
			defineConfig({
				preview: {
					functions: {
						alpha: {
							name: "Alpha",
							source: "./alpha.ts",
							env: { OK: "present" },
						},
						beta: {
							name: "Beta",
							source: "./beta.ts",
							env: {
								OK: "present",
								// @ts-expect-error simulates an unset process.env.SECRET_TOKEN.
								secretToken: undefined,
							},
						},
					},
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ConfigValidationError);
		if (!(caught instanceof ConfigValidationError)) throw caught;
		const issue = caught.issues.join("\n");
		expect(issue).toContain("preview.functions.beta.env.secretToken");
		expect(issue).toContain('Environment variable "secretToken"');
		expect(issue).toContain('function "beta"');
		// The healthy function/keys must not be implicated.
		expect(issue).not.toContain('function "alpha"');
		expect(issue).not.toContain('"OK"');
	});

	test("rejects an invalid function slug (record key) at definition time", () => {
		expect(() =>
			defineConfig({
				preview: {
					functions: {
						"Hello World": { name: "Bad", source: "./x.ts" },
					},
				},
			}),
		).toThrow(ConfigValidationError);
	});

	test("rejects a hyphenated function slug (only letters and digits allowed)", () => {
		expect(() =>
			defineConfig({
				preview: {
					functions: {
						"hello-world": { name: "H", source: "./x.ts" },
					},
				},
			}),
		).toThrow(ConfigValidationError);
	});

	test("rejects a function slug longer than 20 chars", () => {
		expect(() =>
			defineConfig({
				preview: {
					functions: {
						["a".repeat(21)]: { name: "L", source: "./x.ts" },
					},
				},
			}),
		).toThrow(ConfigValidationError);
	});

	test("accepts a valid alphanumeric function slug", () => {
		const config = defineConfig({
			preview: { functions: { fn1: { name: "OK", source: "./x.ts" } } },
		});
		expect(
			resolveConfig(config, { name: "preview-1", exists: false }).preview
				?.functions[0].slug,
		).toBe("fn1");
	});

	test("ignores branch tuning for a function slug not declared statically", () => {
		// The type system blocks unknown slugs in the closure (see the type-constraint
		// tests); at runtime an unknown slug that slips past types is simply ignored — it
		// can never fabricate a function that isn't statically declared. We bypass the
		// slug-narrowing guard via `unknown` (the value is still a well-typed BranchTuning).
		const ghostTuning: BranchTuning = {
			preview: { functions: { ghost: { runtime: "nodejs24" } } },
		};
		const config = defineConfig({
			preview: {
				functions: { hello: { name: "Hello", source: "./h.ts" } },
			},
			branch: (() => ghostTuning) as unknown as BranchTuningFn<{
				functions: { hello: { name: string; source: string } };
			}>,
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		// Only the statically declared `hello` is resolved; the ghost slug is dropped.
		expect(resolved.preview?.functions.map((f) => f.slug)).toEqual([
			"hello",
		]);
	});

	test("passes the branch target to the closure for per-branch decisions", () => {
		const config = defineConfig({
			branch: (branch) => ({ protected: branch.name === "main" }),
		});
		expect(
			resolveConfig(config, { name: "main", exists: true }).protected,
		).toBe(true);
		expect(
			resolveConfig(config, { name: "dev", exists: false }).protected,
		).toBe(false);
	});

	test("treats a branch closure returning undefined as no tuning", () => {
		// A closure that returns nothing is not part of the public type (it must return a
		// BranchTuning), but the runtime must treat a stray `undefined` as empty tuning. We
		// bypass the return-type guard via `unknown` rather than fabricating a `void` type.
		const config = defineConfig({
			auth: true,
			branch: (() => undefined) as unknown as BranchTuningFn,
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.authEnabled).toBe(true);
		expect(resolved.parent).toBeUndefined();
		expect(resolved.protected).toBeUndefined();
	});
});

describe("defineConfig type constraints (compile-time)", () => {
	test("the branch closure cannot tune an undeclared function slug", () => {
		defineConfig({
			preview: { functions: { hello: { name: "H", source: "./h.ts" } } },
			// @ts-expect-error "goodbye" is not a declared function slug.
			branch: () => ({
				preview: { functions: { goodbye: { runtime: "nodejs24" } } },
			}),
		});
	});

	test("the branch closure cannot add a service toggle", () => {
		defineConfig({
			// @ts-expect-error `auth` is a static top-level toggle, not branch tuning.
			branch: () => ({ auth: true }),
		});
	});

	test("the branch closure cannot redeclare a function's source", () => {
		defineConfig({
			preview: { functions: { hello: { name: "H", source: "./h.ts" } } },
			// @ts-expect-error `source` is static; tuning only sets runtime.
			branch: () => ({
				preview: { functions: { hello: { source: "./other.ts" } } },
			}),
		});
	});

	test("the branch closure cannot tune function memory", () => {
		defineConfig({
			preview: { functions: { hello: { name: "H", source: "./h.ts" } } },
			// @ts-expect-error function memory is fixed at 2048 and not configurable.
			branch: () => ({
				preview: { functions: { hello: { memoryMib: 512 } } },
			}),
		});
	});

	test("the preview block accepts all of its declared members (aiGateway/functions/buckets)", () => {
		// Regression: when `preview` was typed as the bare generic `Preview`, editors saw
		// `{} | undefined` and offered no member hints. Intersecting with `PreviewInput` keeps
		// the field's full shape, so every declared member type-checks in place.
		defineConfig({
			preview: {
				aiGateway: { enabled: true },
				functions: { hello: { name: "H", source: "./h.ts" } },
				buckets: { uploads: { access: "public_read" } },
			},
		});
	});

	test("the preview block rejects an unknown member (type + runtime)", () => {
		expect(() =>
			defineConfig({
				// @ts-expect-error `gateway` is not a PreviewInput member (it's `aiGateway`).
				preview: { gateway: { enabled: true } },
			}),
		).toThrow(ConfigValidationError);
	});

	test("a bucket access level is constrained to the known literals (type + runtime)", () => {
		expect(() =>
			defineConfig({
				preview: {
					// @ts-expect-error access is "private" | "public_read", not an arbitrary string.
					buckets: { uploads: { access: "world_readable" } },
				},
			}),
		).toThrow(ConfigValidationError);
	});

	test("intersecting the generics still infers function slugs for the branch closure", () => {
		// The autocomplete fix (Preview & PreviewInput) must not weaken slug inference: the
		// closure can tune a declared slug but not an undeclared one.
		defineConfig({
			preview: { functions: { hello: { name: "H", source: "./h.ts" } } },
			branch: () => ({
				preview: { functions: { hello: { runtime: "nodejs24" } } },
			}),
		});
		defineConfig({
			preview: { functions: { hello: { name: "H", source: "./h.ts" } } },
			// @ts-expect-error "bye" is not a declared function slug.
			branch: () => ({
				preview: { functions: { bye: { runtime: "nodejs24" } } },
			}),
		});
	});
});

describe("defineConfig — Data API config", () => {
	test("resolves a bare `dataApi: true` to a neon-auth integration", () => {
		const config = defineConfig({ auth: true, dataApi: true });
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.dataApiEnabled).toBe(true);
		expect(resolved.dataApi).toEqual({ authProvider: "neon" });
	});

	test("resolves neon-auth settings (camelCase, undefined dropped)", () => {
		const config = defineConfig({
			auth: true,
			dataApi: {
				settings: {
					dbMaxRows: 1000,
					dbSchemas: ["public", "api"],
					dbExtraSearchPath: undefined,
				},
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.dataApi).toEqual({
			authProvider: "neon",
			settings: { dbMaxRows: 1000, dbSchemas: ["public", "api"] },
		});
	});

	test("resolves external-auth wiring without requiring Neon Auth", () => {
		const config = defineConfig({
			dataApi: {
				authProvider: "external",
				jwksUrl: "https://idp.example.com/.well-known/jwks.json",
				providerName: "Clerk",
				jwtAudience: "my-api",
				settings: { openapiMode: "ignore-privileges" },
			},
		});
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.dataApi).toEqual({
			authProvider: "external",
			jwksUrl: "https://idp.example.com/.well-known/jwks.json",
			providerName: "Clerk",
			jwtAudience: "my-api",
			settings: { openapiMode: "ignore-privileges" },
		});
	});

	test("omits the resolved dataApi block when disabled", () => {
		const config = defineConfig({ dataApi: false });
		const resolved = resolveConfig(config, { name: "main", exists: true });
		expect(resolved.dataApiEnabled).toBe(false);
		expect(resolved.dataApi).toBeUndefined();
	});

	test("throws at runtime when a neon Data API is enabled without auth", () => {
		// Bypass the static guard (as a non-typed / JS caller would) to exercise the zod check.
		expect(() => defineConfig({ dataApi: true } as never)).toThrow(
			ConfigValidationError,
		);
	});

	test("throws at runtime when external-only fields are used with neon auth", () => {
		expect(() =>
			defineConfig({
				auth: true,
				dataApi: { jwksUrl: "https://x" } as never,
			}),
		).toThrow(ConfigValidationError);
	});

	// ─── Static (type-level) guarantees ─────────────────────────────────────────

	test("static: external-only fields are forbidden with neon auth", () => {
		// Type error (jwksUrl is `never` on the neon variant) AND a runtime rejection.
		expect(() =>
			defineConfig({
				auth: true,
				dataApi: {
					authProvider: "neon",
					// @ts-expect-error jwksUrl is only allowed with authProvider: "external".
					jwksUrl: "https://idp.example.com/jwks.json",
				},
			}),
		).toThrow(ConfigValidationError);
	});

	test("static: a neon Data API requires top-level auth", () => {
		expect(() =>
			// @ts-expect-error dataApi (neon) needs `auth` enabled — `auth` is now required.
			defineConfig({ dataApi: true }),
		).toThrow(ConfigValidationError);
		expect(() =>
			// @ts-expect-error same, with the object form.
			defineConfig({ dataApi: { settings: { dbMaxRows: 10 } } }),
		).toThrow(ConfigValidationError);
		// These satisfy it and must type-check (and not throw):
		defineConfig({ auth: true, dataApi: true });
		defineConfig({ auth: {}, dataApi: { settings: { dbMaxRows: 10 } } });
		// (An explicit `auth: false` is caught at runtime by the zod cross-field check.)
	});

	test("static: an external Data API does not require auth", () => {
		defineConfig({
			dataApi: {
				authProvider: "external",
				jwksUrl: "https://idp.example.com/jwks.json",
			},
		});
	});

	describe("default-branch-only customDomains", () => {
		test("applies static customDomains on the default branch when tuning omits the key", () => {
			const config = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							customDomains: ["Docs.Example.COM."],
						},
					},
				},
				branch: () => ({
					preview: {
						functions: {
							hello: { runtime: "nodejs24" },
						},
					},
				}),
			});
			expect(
				resolveConfig(config, {
					name: "main",
					exists: true,
					isDefault: true,
				}).preview?.functions[0]?.customDomains,
			).toEqual(["docs.example.com"]);
		});

		test("does not apply static customDomains on a non-default branch", () => {
			const config = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							customDomains: ["docs.example.com"],
						},
					},
				},
			});
			expect(
				resolveConfig(config, {
					name: "dev",
					exists: true,
					isDefault: false,
				}).preview?.functions[0]?.customDomains,
			).toBeUndefined();
			expect(
				resolveConfig(config, { name: "dev", exists: false }).preview
					?.functions[0]?.customDomains,
			).toBeUndefined();
			expect(
				resolveConfig(config, { name: "main", exists: true }).preview
					?.functions[0]?.customDomains,
			).toBeUndefined();
		});

		test("still applies static triggers and env on a non-default branch", () => {
			const config = defineConfig({
				functions: {
					hello: {
						name: "Hello",
						source: "./hello.ts",
						env: { TOKEN: "secret" },
						customDomains: ["docs.example.com"],
					},
				},
				triggers: {
					hourly: {
						type: "schedule",
						function: "hello",
						cron: "0 * * * *",
					},
				},
			});
			const resolved = resolveConfig(config, {
				name: "dev",
				exists: true,
				isDefault: false,
			});
			expect(
				resolved.preview?.functions[0]?.customDomains,
			).toBeUndefined();
			expect(resolved.preview?.functions[0]?.env).toEqual({
				TOKEN: "secret",
			});
			expect(resolved.triggers).toEqual([
				{
					type: "schedule",
					name: "hourly",
					functionSlug: "hello",
					cron: "0 * * * *",
					functionPath: "/",
				},
			]);
		});

		test("lets tuning set a custom domain on a non-default branch", () => {
			const config = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							customDomains: ["docs.example.com"],
						},
					},
				},
				branch: (branch) => ({
					preview: {
						functions: {
							hello: branch.isDefault
								? {}
								: { customDomains: ["preview.example.com"] },
						},
					},
				}),
			});
			expect(
				resolveConfig(config, {
					name: "preview",
					exists: true,
					isDefault: false,
				}).preview?.functions[0]?.customDomains,
			).toEqual(["preview.example.com"]);
		});

		test("tuning [] on the default branch registers nothing", () => {
			const config = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							customDomains: ["docs.example.com"],
						},
					},
				},
				branch: () => ({
					preview: {
						functions: {
							hello: { customDomains: [] },
						},
					},
				}),
			});
			expect(
				resolveConfig(config, {
					name: "main",
					exists: true,
					isDefault: true,
				}).preview?.functions[0]?.customDomains,
			).toEqual([]);
		});

		test("tuning [] on one function clears a static hostname overlap", () => {
			const config = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							customDomains: ["docs.example.com"],
						},
						other: {
							name: "Other",
							source: "./other.ts",
							customDomains: ["docs.example.com"],
						},
					},
				},
				branch: () => ({
					preview: {
						functions: {
							other: { customDomains: [] },
						},
					},
				}),
			});
			const resolved = resolveConfig(config, {
				name: "main",
				exists: true,
				isDefault: true,
			});
			expect(
				resolved.preview?.functions.map((fn) => [
					fn.slug,
					fn.customDomains,
				]),
			).toEqual([
				["hello", ["docs.example.com"]],
				["other", []],
			]);
		});

		test("rejects the same hostname on two functions after merge", () => {
			expect(() =>
				resolveConfig(
					defineConfig({
						preview: {
							functions: {
								hello: {
									name: "Hello",
									source: "./hello.ts",
									customDomains: ["docs.example.com"],
								},
								other: {
									name: "Other",
									source: "./other.ts",
								},
							},
						},
						branch: () => ({
							preview: {
								functions: {
									other: {
										customDomains: ["docs.example.com"],
									},
								},
							},
						}),
					}),
					{ name: "main", exists: true, isDefault: true },
				),
			).toThrow(/used by both function "hello" and "other"/);
		});

		test("rejects overlapping static customDomains on the default branch", () => {
			expect(() =>
				resolveConfig(
					defineConfig({
						preview: {
							functions: {
								hello: {
									name: "Hello",
									source: "./hello.ts",
									customDomains: ["docs.example.com"],
								},
								other: {
									name: "Other",
									source: "./other.ts",
									customDomains: ["docs.example.com"],
								},
							},
						},
					}),
					{ name: "main", exists: true, isDefault: true },
				),
			).toThrow(/used by both function "hello" and "other"/);
		});

		test("does not treat overlapping static customDomains as a conflict on a non-default branch", () => {
			const config = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							customDomains: ["docs.example.com"],
						},
						other: {
							name: "Other",
							source: "./other.ts",
							customDomains: ["docs.example.com"],
						},
					},
				},
			});
			expect(
				resolveConfig(config, {
					name: "dev",
					exists: true,
					isDefault: false,
				}).preview?.functions.map((fn) => fn.customDomains),
			).toEqual([undefined, undefined]);
		});
	});
});
