import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "@neon/config";
import {
	loadConfigFromFile,
	type PythonProjectInspection,
} from "@neon/config-runtime";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { renderNeonConfig } from "../config_template";
import { PromptCancelled } from "../functions/add_python";
import { test } from "../test_utils/fixtures";
import { addCmd, addToConfig } from "./config";

describe("config add", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-config-add-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	const read = (name: string) => readFileSync(join(workspace, name), "utf8");

	test("add function declares the function and writes its handler", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "sendemail", name: "Send Email" },
		});

		expect(read("neon.ts")).toContain(
			'sendemail: { name: "Send Email", source: "./functions/sendemail.ts" }',
		);
		expect(read("functions/sendemail.ts")).toBe(
			`export default async function sendemail(): Promise<Response> {
  return new Response("Hello from Neon Functions");
}
`,
		);
	});

	test.each([
		[{ setup: "node setup.ts", deploy: "node deploy.ts" }, "setup"],
		[{ deploy: "node deploy.ts" }, "deploy"],
	])("names the script of an app with @neon/vite that provisions a service: %j", async (scripts, name) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		writeFileSync(join(workspace, "package-lock.json"), "{}");
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({
				devDependencies: { "@neon/vite": "0.3.0" },
				scripts,
			}),
		);
		const added = await addToConfig({
			cwd: workspace,
			target: { kind: "service", service: "auth" },
		});
		expect(added?.nextSteps.join()).toMatch(
			new RegExp(`^Next: \`cd .* && npm run ${name}\` to provision\\.$`),
		);
	});

	test("add function leaves an existing handler untouched", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		mkdirSync(join(workspace, "functions"));
		const original = "export default { async fetch() {} };\n";
		writeFileSync(join(workspace, "functions/sendemail.ts"), original);

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "sendemail" },
		});

		expect(read("functions/sendemail.ts")).toBe(original);
		expect(read("neon.ts")).toContain(
			'sendemail: { name: "sendemail", source: "./functions/sendemail.ts" }',
		);
	});

	test("add function follows the config file's language and an explicit --source", async () => {
		writeFileSync(
			join(workspace, "neon.mjs"),
			"export default {\n  auth: false,\n};\n",
		);

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "cron", source: "jobs/cron.js" },
		});

		expect(read("neon.mjs")).toContain('source: "./jobs/cron.js"');
		expect(read("jobs/cron.js")).toBe(
			`export default async function cron() {
  return new Response("Hello from Neon Functions");
}
`,
		);
	});

	test("names the handler `handler` when the slug is a reserved word", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "default" },
		});

		expect(read("functions/default.ts")).toContain(
			"export default async function handler()",
		);

		// Illegal as an ECMAScript module declaration name too.
		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "eval" },
		});
		expect(read("functions/eval.ts")).toContain(
			"export default async function handler()",
		);
	});

	test("rejects __proto__ as a bucket name", async () => {
		const original = renderNeonConfig([]);
		writeFileSync(join(workspace, "neon.ts"), original);

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "bucket", name: "__proto__" },
			}),
		).rejects.toThrow(/"__proto__" cannot be used as a bucket name/);

		expect(read("neon.ts")).toBe(original);
	});

	test("rejects a slug the platform would reject, before writing anything", async () => {
		const original = renderNeonConfig([]);
		writeFileSync(join(workspace, "neon.ts"), original);

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "function", slug: "send-email" },
			}),
		).rejects.toThrow(/1-20 lowercase letters and digits.*Try "sendemail"/);

		expect(read("neon.ts")).toBe(original);
		expect(existsSync(join(workspace, "functions"))).toBe(false);
	});

	test("rejects a function that is already declared without touching its handler", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "sendemail" },
		});
		const declared = read("neon.ts");
		writeFileSync(join(workspace, "functions/sendemail.ts"), "// mine\n");

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "function", slug: "sendemail", name: "Other" },
			}),
		).rejects.toThrow(/already declares function "sendemail"/);

		expect(read("neon.ts")).toBe(declared);
		expect(read("functions/sendemail.ts")).toBe("// mine\n");
	});

	test("add auth on an enabled project changes nothing", async () => {
		const original = renderNeonConfig(["auth"]);
		writeFileSync(join(workspace, "neon.ts"), original);

		await addCmd({
			cwd: workspace,
			target: { kind: "service", service: "auth" },
		});

		expect(read("neon.ts")).toBe(original);
	});

	test("add realtime declares Realtime without making an API request", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["config", "add", "realtime", "--no-install"], {
			unreachableHost: true,
			code: 0,
			cwd: workspace,
			snapshot: false,
		});

		expect(read("neon.ts")).toContain("preview: {\n    realtime: true,");
	});

	test("add search declares search: true without making an API request", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		const { stderr } = await testCliCommand(["config", "add", "search"], {
			unreachableHost: true,
			code: 0,
			cwd: workspace,
			snapshot: false,
		});

		expect(read("neon.ts")).toContain("  auth: false,\n  search: true,\n");
		expect(stderr).toContain("Updated neon.ts: added search: true.");
		expect(stderr).toContain("Next: `neon config plan` to preview");
	});

	test.each([
		["1.16.0", "export const keys = [];\n", false],
		[
			"1.17.0",
			'export const LAKEBASE_SEARCH_EXTENSIONS = ["lakebase_vector", "lakebase_text"];\n',
			true,
		],
	])("add search with the project's @neon/config %s", async (version, dist, writes) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		mkdirSync(join(workspace, "node_modules/@neon/config/dist"), {
			recursive: true,
		});
		writeFileSync(
			join(workspace, "node_modules/@neon/config/package.json"),
			JSON.stringify({ version }),
		);
		writeFileSync(
			join(workspace, "node_modules/@neon/config/dist/index.js"),
			dist,
		);
		const before = read("neon.ts");
		const add = addCmd({
			cwd: workspace,
			target: { kind: "service", service: "search" },
		});

		if (writes) {
			await add;
			expect(read("neon.ts")).toContain("search: true,");
		} else {
			await expect(add).rejects.toThrow(
				"The project's @neon/config predates `search`, so a neon.ts declaring it would stop loading. Upgrade @neon/config in the project first.",
			);
			expect(read("neon.ts")).toBe(before);
		}
	});

	test("add search refuses a defineConfig imported through a local re-export with an older @neon/config", async () => {
		const original =
			'import { defineConfig } from "./config.js";\n\nexport default defineConfig({\n  auth: false,\n});\n';
		writeFileSync(join(workspace, "neon.ts"), original);
		mkdirSync(join(workspace, "node_modules/@neon/config/dist"), {
			recursive: true,
		});
		writeFileSync(
			join(workspace, "node_modules/@neon/config/package.json"),
			JSON.stringify({ version: "1.16.0" }),
		);
		writeFileSync(
			join(workspace, "node_modules/@neon/config/dist/index.js"),
			"export const keys = [];\n",
		);

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "service", service: "search" },
			}),
		).rejects.toThrow(/predates `search`/);
		expect(read("neon.ts")).toBe(original);
	});

	test("add search edits a bare object export even with an older @neon/config installed", async () => {
		writeFileSync(
			join(workspace, "neon.mjs"),
			'// import { defineConfig } from "@neon/config/v1";\nexport default {\n  auth: false,\n};\n',
		);
		mkdirSync(join(workspace, "node_modules/@neon/config/dist"), {
			recursive: true,
		});
		writeFileSync(
			join(workspace, "node_modules/@neon/config/package.json"),
			JSON.stringify({ version: "1.16.0" }),
		);
		writeFileSync(
			join(workspace, "node_modules/@neon/config/dist/index.js"),
			"export const keys = [];\n",
		);

		await addCmd({
			cwd: workspace,
			config: "neon.mjs",
			target: { kind: "service", service: "search" },
		});

		expect(read("neon.mjs")).toBe(
			'// import { defineConfig } from "@neon/config/v1";\nexport default {\n  auth: false,\n  search: true,\n};\n',
		);
	});

	test("add realtime writes repeatable allowed origins", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"config",
				"add",
				"realtime",
				"--no-install",
				"--allowed-origin",
				"https://app.example.com",
				"--allowed-origin",
				"http://localhost:3000",
			],
			{
				unreachableHost: true,
				code: 0,
				cwd: workspace,
				snapshot: false,
			},
		);

		expect(read("neon.ts")).toContain(
			'preview: {\n    realtime: { allowedOrigins: ["https://app.example.com","http://localhost:3000"] },',
		);
	});

	const withOrigins = (origins: string, before = "") =>
		`${before}export default {\n  preview: {\n    realtime: {\n      ${origins},\n    },\n  },\n};\n`;
	const addOrigin = {
		kind: "realtime",
		allowedOrigins: ["https://app.example.com"],
	} as const;

	test.for([
		[
			"an arrow function",
			withOrigins(
				'allowedOrigins: (branch) => branch.isDefault ? ["https://a.dev"] : ["*"]',
			),
		],
		["a method", withOrigins('allowedOrigins(branch) { return ["*"]; }')],
		[
			"a name",
			withOrigins(
				"allowedOrigins: originsOf",
				'const originsOf = (branch) => ["*"];\n',
			),
		],
		["an indexed array", withOrigins('allowedOrigins: [() => ["*"]][0]')],
		[
			"a getter",
			withOrigins('get allowedOrigins() { return () => ["*"]; }'),
		],
	])("add realtime --allowed-origin keeps %s that chooses the origins", async ([
		,
		source,
	]) => {
		writeFileSync(join(workspace, "neon.mjs"), source);

		await expect(
			addCmd({ cwd: workspace, config: "neon.mjs", target: addOrigin }),
		).rejects.toThrow(
			"preview.realtime.allowedOrigins in neon.mjs is a function of the branch, so --allowed-origin can't change it. Edit the function to return the new origins for the branches that need them.",
		);
		expect(read("neon.mjs")).toBe(source);
	});

	test("add realtime --allowed-origin still replaces an array given by name", async () => {
		const names = 'const origins = ["https://old.example.com"];\n';
		writeFileSync(
			join(workspace, "neon.mjs"),
			withOrigins("allowedOrigins: origins", names),
		);

		await addCmd({ cwd: workspace, config: "neon.mjs", target: addOrigin });

		expect(read("neon.mjs")).toBe(
			withOrigins('allowedOrigins: ["https://app.example.com"]', names),
		);
	});

	test("add realtime without origins leaves a function alone", async () => {
		const source = withOrigins('allowedOrigins: () => ["*"]');
		writeFileSync(join(workspace, "neon.mjs"), source);

		await addCmd({
			cwd: workspace,
			config: "neon.mjs",
			target: { kind: "realtime" },
		});

		expect(read("neon.mjs")).toBe(source);
	});

	test("add realtime rejects an invalid allowed origin before writing", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"config",
				"add",
				"realtime",
				"--no-install",
				"--allowed-origin",
				"https://app.example.com/path",
			],
			{
				unreachableHost: true,
				code: 1,
				cwd: workspace,
				snapshot: false,
				stderr: 'ERROR: Invalid Neon config: - preview.realtime.allowedOrigins[0]: expected "*" or an http(s) origin with no path, query, or fragment',
			},
		);

		expect(existsSync(join(workspace, "neon.ts"))).toBe(false);
	});

	test("edits the linked project's neon.ts from a subdirectory", async () => {
		writeFileSync(join(workspace, ".neon"), "{}\n");
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		const sub = join(workspace, "apps", "web");
		mkdirSync(sub, { recursive: true });

		await addCmd({
			cwd: sub,
			target: { kind: "function", slug: "hook" },
		});

		expect(read("neon.ts")).toContain("hook:");
		expect(existsSync(join(sub, "neon.ts"))).toBe(false);
		// The handler sits beside the neon.ts that references it, not beside cwd.
		expect(existsSync(join(workspace, "functions", "hook.ts"))).toBe(true);
	});

	test("ignores a parent's neon.ts when no .neon links it", async () => {
		const parentConfig = renderNeonConfig([]);
		writeFileSync(join(workspace, "neon.ts"), parentConfig);
		const sub = join(workspace, "apps", "web");
		mkdirSync(sub, { recursive: true });

		await addCmd({
			cwd: sub,
			install: false,
			target: { kind: "service", service: "ai-gateway" },
		});

		expect(read("neon.ts")).toBe(parentConfig);
		expect(readFileSync(join(sub, "neon.ts"), "utf8")).toContain(
			"aiGateway: true",
		);
	});

	test("--config edits the named file", async () => {
		writeFileSync(join(workspace, "other.ts"), renderNeonConfig([]));

		await addCmd({
			cwd: workspace,
			config: "other.ts",
			target: { kind: "service", service: "ai-gateway" },
		});

		expect(read("other.ts")).toContain("aiGateway: true");
		expect(existsSync(join(workspace, "neon.ts"))).toBe(false);
	});

	test("--config that does not exist is an error", async () => {
		await expect(
			addCmd({
				cwd: workspace,
				config: "missing.ts",
				target: { kind: "service", service: "auth" },
			}),
		).rejects.toThrow(/--config missing\.ts does not exist/);
	});

	test("creates neon.ts and installs the packages when the project has none", async () => {
		const calls: { args: string[]; cwd: string }[] = [];

		await addCmd({
			cwd: workspace,
			target: { kind: "service", service: "data-api" },
			run: (_cmd, args, cwd) => {
				calls.push({ args, cwd });
				return Promise.resolve({ ok: true });
			},
		});

		expect(read("neon.ts")).toContain("auth: true,\n  dataApi: true,");
		expect(read("neon.ts")).toContain("@neon/config/v1");
		expect(calls).toHaveLength(1);
		expect(calls[0].args).toEqual(
			expect.arrayContaining(["@neon/config", "@neon/env"]),
		);
	});

	test("does not install anything when it only edits an existing neon.ts", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		const calls: string[][] = [];

		await addCmd({
			cwd: workspace,
			target: { kind: "service", service: "auth" },
			run: (_cmd, args) => {
				calls.push(args);
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toHaveLength(0);
	});

	test("a layout it cannot edit is refused and the file is left as it was", async () => {
		const original = "export default defineConfig({ auth: false });\n";
		writeFileSync(join(workspace, "neon.ts"), original);

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "function", slug: "sendemail" },
			}),
		).rejects.toThrow(/Declare it by hand:[\s\S]*sendemail:/);

		expect(read("neon.ts")).toBe(original);
		// A refused edit writes nothing.
		expect(existsSync(join(workspace, "functions"))).toBe(false);
	});

	// An edit that produces the right text but a file that doesn't load is still broken:
	// `defineConfig` validates at module-eval time. Run a sequence of adds on the starter
	// policy and load each result through the loader the CLI uses.
	//
	// The temp project lives under the package's own `node_modules` so the loader resolves
	// `@neon/config/v1` by walking up exactly as it would in a user's project.
	test("every edited policy loads and resolves", async () => {
		const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
		const project = mkdtempSync(
			join(packageRoot, "node_modules", ".neon-config-add-"),
		);
		try {
			writeFileSync(join(project, "neon.ts"), renderNeonConfig([]));
			const adds = [
				{ kind: "service", service: "data-api" },
				{ kind: "service", service: "search" },
				{ kind: "service", service: "ai-gateway" },
				{ kind: "function", slug: "sendemail" },
				{ kind: "function", slug: "cron", name: "Cron job" },
				{ kind: "bucket", name: "user-uploads", access: "public_read" },
				{ kind: "bucket", name: "assets" },
			] as const;
			for (const target of adds) {
				await addCmd({ cwd: project, target });
			}

			const { config } = await loadConfigFromFile({
				path: join(project, "neon.ts"),
			});
			const resolved = resolveConfig(config, {
				name: "dev",
				exists: false,
				isDefault: false,
			});

			expect({
				authEnabled: resolved.authEnabled,
				dataApiEnabled: resolved.dataApiEnabled,
				searchPolicy: resolved.searchPolicy,
				aiGateway: resolved.preview?.aiGatewayEnabled ?? false,
				functions: (resolved.preview?.functions ?? []).map(
					(fn) => `${fn.slug}:${fn.name}:${fn.source}`,
				),
				buckets: (resolved.preview?.buckets ?? []).map(
					(bucket) => `${bucket.name}:${bucket.access}`,
				),
			}).toEqual({
				authEnabled: true,
				dataApiEnabled: true,
				searchPolicy: "enabled",
				aiGateway: true,
				functions: [
					"sendemail:sendemail:./functions/sendemail.ts",
					"cron:Cron job:./functions/cron.ts",
				],
				buckets: ["user-uploads:public_read", "assets:private"],
			});
			// The starter policy's branch closure has to survive every edit.
			expect(resolved.ttlSeconds).toBe(7 * 24 * 60 * 60);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});

	// `config add` must run with NO auth and NO network, like `config init`. An unreachable
	// host proves neither the auth middleware nor the project resolver reached out.
	test("runs offline end to end", async ({ testCliCommand }) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		const { stderr } = await testCliCommand(
			["config", "add", "function", "sendemail", "--name", "Send Email"],
			{ unreachableHost: true, code: 0, cwd: workspace, snapshot: false },
		);

		expect(read("neon.ts")).toContain('sendemail: { name: "Send Email"');
		expect(existsSync(join(workspace, "functions/sendemail.ts"))).toBe(
			true,
		);
		expect(stderr).toContain("Created functions/sendemail.ts");
		expect(stderr).toContain("Updated neon.ts: added functions.sendemail");
	});

	test("add bucket --access reaches the file through yargs", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		await testCliCommand(
			["config", "add", "bucket", "avatars", "--access", "public_read"],
			{ unreachableHost: true, code: 0, cwd: workspace, snapshot: false },
		);

		expect(read("neon.ts")).toContain('avatars: { access: "public_read" }');
	});

	test("an invalid --access is refused by yargs", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		const { stderr } = await testCliCommand(
			["config", "add", "bucket", "avatars", "--access", "public"],
			{ unreachableHost: true, code: 1, cwd: workspace, snapshot: false },
		);

		expect(stderr).toContain('"private", "public_read"');
		expect(read("neon.ts")).toBe(renderNeonConfig([]));
	});

	test("an unknown flag is refused before anything is written", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		const { stderr } = await testCliCommand(
			["config", "add", "function", "worker", "--src", "src/worker.ts"],
			{ unreachableHost: true, code: 1, cwd: workspace, snapshot: false },
		);

		expect(stderr).toContain("Unknown argument: src");
		expect(read("neon.ts")).toBe(renderNeonConfig([]));
		expect(existsSync(join(workspace, "functions"))).toBe(false);
	});

	test("the suggested next commands carry an explicit --config", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		writeFileSync(join(workspace, "my neon.ts"), renderNeonConfig([]));

		const { stderr } = await testCliCommand(
			["config", "add", "auth", "--config", "my neon.ts", "--no-install"],
			{ unreachableHost: true, code: 0, cwd: workspace, snapshot: false },
		);

		expect(stderr).toContain("config plan --config 'my neon.ts'");
		expect(stderr).toContain("config apply --config 'my neon.ts'");
	});

	test("init --services on an existing neon.ts points at config add", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));

		const { stderr } = await testCliCommand(
			["config", "init", "--no-install", "--services", "auth"],
			{ unreachableHost: true, code: 0, cwd: workspace, snapshot: false },
		);

		expect(stderr).toContain("--services was ignored");
		expect(stderr).toContain("config add");
		expect(read("neon.ts")).toBe(renderNeonConfig([]));
	});
});

describe("config add function with a source directory", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-config-add-dir-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	const read = (name: string) => readFileSync(join(workspace, name), "utf8");
	const tree = (files: Record<string, string>) => {
		for (const [path, contents] of Object.entries(files)) {
			mkdirSync(dirname(join(workspace, path)), { recursive: true });
			writeFileSync(join(workspace, path), contents);
		}
	};

	/** What reading the project finds, standing in for the CLI's own Python. */
	const finds =
		(found: PythonProjectInspection) =>
		async (options: { entrypoint?: string | undefined }) =>
			options.entrypoint === undefined
				? found
				: { ...found, app: { error: "not checked" } };

	const DJANGO: PythonProjectInspection = {
		lock: { path: "uv.lock" },
		app: {
			app: "mysite.asgi:application",
			via: "django",
			file: "mysite/asgi.py",
			framework: {
				name: "django",
				wsgi: false,
				file: "mysite/asgi.py",
				line: 3,
			},
		},
	};

	test("declares a Python project with what it found, one property per line", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({ "site/pyproject.toml": "", "site/manage.py": "" });

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "site", source: "site" },
			prompter: null,
			inspectPython: finds(DJANGO),
		});

		expect(read("neon.ts")).toContain(
			[
				"    site: {",
				'      name: "site",',
				'      source: "./site",',
				'      runtime: "python314",',
				'      entrypoint: "mysite.asgi:application",',
				'      build: "python manage.py collectstatic --noinput",',
				"    },",
			].join("\n"),
		);
		// No Node handler is written for a Python function.
		expect(existsSync(join(workspace, "functions"))).toBe(false);
	});

	test("refuses a Python function when the project's @neon/config predates them", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({
			"api/pyproject.toml": "",
			"node_modules/@neon/config/package.json": '{"version": "1.14.0"}',
			"node_modules/@neon/config/dist/index.js":
				'export const runtimes = ["nodejs24"];\n',
		});
		const before = read("neon.ts");

		await expect(
			addCmd({
				cwd: workspace,
				target: {
					kind: "function",
					slug: "api",
					source: "api",
					python: { entrypoint: "main:app" },
				},
				prompter: null,
				inspectPython: finds(DJANGO),
			}),
		).rejects.toThrow(
			"The project's @neon/config 1.14.0 predates Python functions, so a neon.ts declaring one would stop loading. Upgrade @neon/config in the project first.",
		);
		expect(read("neon.ts")).toBe(before);
	});

	test("refuses an app found in the project that neon.ts can't name", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({ "api/pyproject.toml": "" });
		const before = read("neon.ts");

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "function", slug: "api", source: "api" },
				prompter: null,
				inspectPython: finds({
					lock: { path: "uv.lock" },
					app: {
						app: "módulo:app",
						via: "pyproject",
						file: "módulo.py",
					},
				}),
			}),
		).rejects.toThrow(
			"The project's app is módulo:app, but neon.ts can't use it",
		);
		expect(read("neon.ts")).toBe(before);
	});

	test("cancelling a question writes nothing and isn't an error", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({ "api/pyproject.toml": "" });
		const before = read("neon.ts");

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "function", slug: "api", source: "api" },
				prompter: {
					async select() {
						throw new PromptCancelled();
					},
					async text() {
						throw new PromptCancelled();
					},
				},
				inspectPython: finds(DJANGO),
			}),
		).resolves.toBeUndefined();
		expect(read("neon.ts")).toBe(before);
	});

	test("creating neon.ts for a Python function installs nothing", async () => {
		tree({ "api/pyproject.toml": "" });
		const calls: string[][] = [];

		await addCmd({
			cwd: workspace,
			target: {
				kind: "function",
				slug: "api",
				source: "./api/",
				python: { entrypoint: "main:app" },
			},
			prompter: null,
			inspectPython: finds(DJANGO),
			run: (_cmd, args) => {
				calls.push(args);
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toEqual([]);
		expect(read("neon.ts")).toContain('runtime: "python314",');
		// main:app is what neon.ts defaults to, so it isn't written.
		expect(read("neon.ts")).not.toContain("entrypoint");
	});

	test("asks which runtime, proposing what the directory looks like", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({ "api/pyproject.toml": "" });
		const questions: { message: string; initial: string }[] = [];

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "api", source: "api" },
			prompter: {
				async select(message, choices, initial) {
					questions.push({ message, initial });
					if (message === "Runtime") {
						expect(choices[0]).toMatchObject({
							value: "python314",
							description: "./api has pyproject.toml",
						});
					}
					return initial;
				},
				async text(message, initial) {
					questions.push({ message, initial });
					return initial;
				},
			},
			inspectPython: finds(DJANGO),
		});

		expect(questions.map((question) => question.message)).toEqual([
			"Runtime",
			"Framework",
			"App entrypoint (module:attr)",
			"Build command, run before each deploy",
		]);
		expect(questions[0].initial).toBe("python314");
	});

	test("declares a Node project directory without writing a handler", async () => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({
			"web/index.ts": "export default {};\n",
			"web/pyproject.toml": "",
		});

		await addCmd({
			cwd: workspace,
			target: { kind: "function", slug: "web", source: "web" },
			prompter: null,
		});

		expect(read("neon.ts")).toContain(
			'web: { name: "web", source: "./web" }',
		);
	});

	test.each([
		[
			"a directory with neither kind of project",
			{ "empty/README.md": "" },
			{ source: "empty" },
			"./empty has no index.ts, index.js or index.mjs for a Node function to start from, and no pyproject.toml for a Python one.",
		],
		[
			"--runtime python314 without a pyproject.toml",
			{ "web/index.ts": "" },
			{ source: "web", runtime: "python314" as const },
			"./web has no pyproject.toml. A Python function's source is a uv project",
		],
		[
			"Python flags on a Node project",
			{ "web/index.ts": "" },
			{ source: "web", python: { entrypoint: "main:app" } },
			"--entrypoint, --framework and --build are for Python functions. Add --runtime python314.",
		],
		[
			"a Python function from a handler file",
			{},
			{ source: "send.ts", runtime: "python314" as const },
			"A Python function's --source is its project directory, the one with its pyproject.toml, and send.ts isn't a directory.",
		],
		[
			"only a requirements.txt",
			{ "api/requirements.txt": "fastapi\n" },
			{ source: "api" },
			"Python functions need a uv project",
		],
	])("refuses %s, writing nothing", async (_case, files, target, message) => {
		const original = renderNeonConfig([]);
		writeFileSync(join(workspace, "neon.ts"), original);
		tree(files);

		await expect(
			addCmd({
				cwd: workspace,
				target: { kind: "function", slug: "fn", ...target },
				prompter: null,
				inspectPython: finds(DJANGO),
			}),
		).rejects.toThrow(message);
		expect(read("neon.ts")).toBe(original);
	});

	test("a Python function it writes loads and resolves", async () => {
		const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
		const project = mkdtempSync(
			join(packageRoot, "node_modules", ".neon-config-add-python-"),
		);
		try {
			writeFileSync(join(project, "neon.ts"), renderNeonConfig([]));
			mkdirSync(join(project, "site"));
			writeFileSync(join(project, "site/pyproject.toml"), "");
			await addCmd({
				cwd: project,
				target: { kind: "function", slug: "site", source: "site" },
				prompter: null,
				inspectPython: finds(DJANGO),
			});
			const { config } = await loadConfigFromFile({
				path: join(project, "neon.ts"),
			});
			const resolved = resolveConfig(config, {
				name: "dev",
				exists: false,
				isDefault: false,
			});
			expect(resolved.preview?.functions).toEqual([
				expect.objectContaining({
					slug: "site",
					source: "./site",
					runtime: "python314",
					entrypoint: "mysite.asgi:application",
					build: "python manage.py collectstatic --noinput",
				}),
			]);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});

	test("functions add is the same command, flags included", async ({
		testCliCommand,
	}) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({ "web/index.ts": "export default {};\n" });

		await testCliCommand(
			[
				"functions",
				"add",
				"web",
				"--source",
				"web",
				"--name",
				"Web",
				"-y",
			],
			{ unreachableHost: true, code: 0, cwd: workspace, snapshot: false },
		);

		expect(read("neon.ts")).toContain(
			'web: { name: "Web", source: "./web" }',
		);
	});

	test("a bare --build is refused", async ({ testCliCommand }) => {
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		tree({ "api/pyproject.toml": "" });

		const { stderr } = await testCliCommand(
			["config", "add", "function", "api", "--source", "api", "--build"],
			{ unreachableHost: true, code: 1, cwd: workspace, snapshot: false },
		);
		expect(stderr).toContain("--build needs a command");
		expect(read("neon.ts")).toBe(renderNeonConfig([]));
	});
});
