import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertFunctionEnv, resolveConfig } from "@neon/config";
import { loadConfigFromFile, PINNED_UV_VERSION } from "@neon/config-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeCommandSuccessExtras } from "../analytics";
import { renderNeonConfig } from "../config_template";
import { openRegistry, type Registry } from "../functions/source";
import { log } from "../log";
import { FIXTURE_REGISTRY_DIR } from "../test_utils/registry";
import {
	formatNewFunctionDone,
	type ScaffoldFromTemplateOptions,
	scaffoldFromTemplate,
} from "./functions_new";

const MAILER_ENV_EXAMPLE = "# API key for the mailer.\nMAILER_API_KEY=\n";

describe("functions new", () => {
	let workspace: string;
	let registry: Registry;

	beforeEach(async () => {
		takeCommandSuccessExtras();
		workspace = mkdtempSync(join(tmpdir(), "neon-functions-new-"));
		writeFileSync(join(workspace, "neon.ts"), renderNeonConfig([]));
		registry = await openRegistry({
			kind: "dir",
			dir: FIXTURE_REGISTRY_DIR,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		// fakeUv() points NEON_UV into the workspace removed below.
		vi.unstubAllEnvs();
		rmSync(workspace, { recursive: true, force: true });
	});

	const read = (path: string) => readFileSync(join(workspace, path), "utf8");
	const install = (name: string, version: string) => {
		const dir = join(workspace, "node_modules", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
	};
	const run = (options: Omit<ScaffoldFromTemplateOptions, "interactive">) =>
		scaffoldFromTemplate({
			cwd: workspace,
			registry,
			interactive: false,
			install: false,
			...options,
		});

	it("scaffolds a router template as one function", async () => {
		const result = await run({
			template: "notes",
			operations: ["list", "health"],
		});

		expect(result).toMatchObject({
			cancelled: false,
			layout: "router",
			routes: ["/list", "/health"],
			functions: [{ slug: "notes", source: "functions/notes/index.ts" }],
			config: { path: "neon.ts", action: "updated" },
		});
		expect(read("functions/notes/list.ts")).toBe(
			readFileSync(
				join(FIXTURE_REGISTRY_DIR, "notes/functions/list.ts"),
				"utf8",
			),
		);
		expect(existsSync(join(workspace, "functions/notes/get.ts"))).toBe(
			false,
		);
		const router = read("functions/notes/index.ts");
		expect(router).toContain('import op0 from "./list";');
		expect(router).toContain('"/health": op1,');
		// eslint-config-next warns on `export default { ... }` (import/no-anonymous-default-export).
		expect(router).not.toMatch(/^export default \{/m);
		expect(read("neon.ts")).toContain(
			'notes: { name: "Notes API", source: "./functions/notes/index.ts" }',
		);
	});

	it("names the project's own dev command with @neon/vite, only when experiments are on", async () => {
		const manifest = (dependencies: Record<string, string>) =>
			writeFileSync(
				join(workspace, "package.json"),
				JSON.stringify({ dependencies, scripts: { dev: "vite" } }),
			);
		const next = async (slug: string) => {
			const result = await run({ template: "notes", slug });
			return result.cancelled ? [] : result.next;
		};
		manifest({ "@neon/vite": "1.0.0" });
		expect(await next("one")).toContain("neon dev");

		vi.stubEnv("NEON_EXPERIMENTAL", "1");
		const own = await next("two");
		// The test does not run in the project, so the command goes there first.
		expect(own.join("\n")).toMatch(/^cd \S+ && \w+ run dev$/m);
		expect(own).not.toContain("neon dev");
		manifest({ vite: "8.0.0" });
		expect(await next("three")).toContain("neon dev");
	});

	it("uses the recommended operations and an operation's own route", async () => {
		const result = await run({ template: "notes" });

		expect(result).toMatchObject({ routes: ["/list", "/note"] });
		expect(existsSync(join(workspace, "functions/notes/health.ts"))).toBe(
			false,
		);
	});

	it("scaffolds a separate template as one function per recommended operation", async () => {
		const result = await run({ template: "mailer" });

		expect(result).toMatchObject({
			environment: ["MAILER_API_KEY"],
			dependencies: ["mailer-sdk@1.2.3"],
		});
		expect(result.cancelled === false && result.nextSteps[0]).toMatch(
			/Install the template's dependencies: `.* -E mailer-sdk@1\.2\.3`/,
		);
		const config = read("neon.ts");
		for (const [slug, id] of [
			["mailsend", "send"],
			["mailget", "get"],
		]) {
			expect(config).toContain(`${slug}: {`);
			expect(config).toContain(`source: "./functions/mailer/${id}.ts"`);
		}
		expect(config).not.toContain("mailcancel");
		expect(existsSync(join(workspace, "functions/mailer/index.ts"))).toBe(
			false,
		);
	});

	it("declares the template's env in neon.ts and lists it in .env.example", async () => {
		await run({ template: "mailer", operations: ["send"] });

		expect(read("neon.ts")).toContain(
			"env: { MAILER_API_KEY: { value: process.env.MAILER_API_KEY, required: true } }",
		);
		expect(read(".env.example")).toBe(MAILER_ENV_EXAMPLE);
		expect(existsSync(join(workspace, ".env.local"))).toBe(false);
	});

	it("reads env from process.env when the installed @neon/config predates declarations", async () => {
		const configPackage = join(
			workspace,
			"node_modules",
			"@neon",
			"config",
		);
		mkdirSync(configPackage, { recursive: true });
		writeFileSync(
			join(configPackage, "package.json"),
			JSON.stringify({ name: "@neon/config", version: "1.12.0" }),
		);
		await run({ template: "mailer", operations: ["send"] });

		expect(read("neon.ts")).toContain(
			"env: { MAILER_API_KEY: process.env.MAILER_API_KEY! }",
		);
	});

	it("appends to an existing .env.example without repeating a name", async () => {
		writeFileSync(join(workspace, ".env.example"), "DATABASE_URL=");
		const expected = `DATABASE_URL=\n\n${MAILER_ENV_EXAMPLE}`;

		const first = await run({ template: "mailer", operations: ["send"] });
		expect(read(".env.example")).toBe(expected);
		expect(first).toMatchObject({
			envExample: { path: ".env.example", added: ["MAILER_API_KEY"] },
		});

		const second = await run({
			template: "mailer",
			operations: ["cancel"],
			slug: "mailer2",
		});
		expect(read(".env.example")).toBe(expected);
		expect(second).not.toHaveProperty("envExample");
	});

	it("points deploy at the env file and notes that dev loads it automatically", async () => {
		const result = await run({ template: "mailer", operations: ["send"] });

		expect(result.cancelled === false && result.nextSteps).toEqual(
			expect.arrayContaining([
				"Set MAILER_API_KEY (API key for the mailer.) in .env.local (`neon dev` loads it automatically).",
				"Next: `neon dev` to run it locally, `neon config apply --env .env.local` to deploy.",
			]),
		);
	});

	it("writes a neon.ts that loads with the env unset, and whose deploy check names it", async () => {
		const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
		const project = mkdtempSync(
			join(packageRoot, "node_modules", ".neon-functions-new-"),
		);
		const previous = process.env.MAILER_API_KEY;
		try {
			writeFileSync(join(project, "neon.ts"), renderNeonConfig([]));
			await run({
				template: "mailer",
				operations: ["send"],
				cwd: project,
			});

			process.env.MAILER_API_KEY = "key_test";
			const { config } = await loadConfigFromFile({
				path: join(project, "neon.ts"),
			});
			expect(config.functions?.mailsend?.env).toEqual({
				MAILER_API_KEY: { value: "key_test", required: true },
			});

			delete process.env.MAILER_API_KEY;
			const unset = await loadConfigFromFile({
				path: join(project, "neon.ts"),
			});
			expect(() => assertFunctionEnv(unset.config, "deploy")).toThrow(
				/"MAILER_API_KEY" for function "mailsend" is required and unset/,
			);
		} finally {
			if (previous === undefined) delete process.env.MAILER_API_KEY;
			else process.env.MAILER_API_KEY = previous;
			rmSync(project, { recursive: true, force: true });
		}
	});

	it("deploys without a variable the template marks required: false", async () => {
		const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
		const project = mkdtempSync(
			join(packageRoot, "node_modules", ".neon-functions-new-"),
		);
		const previous = process.env.PING_URL;
		try {
			writeFileSync(join(project, "neon.ts"), renderNeonConfig([]));
			await run({ template: "pinger", cwd: project });

			expect(readFileSync(join(project, "neon.ts"), "utf8")).toContain(
				"env: { PING_URL: { value: process.env.PING_URL, required: true }, PING_LABEL: { value: process.env.PING_LABEL, required: false } }",
			);
			process.env.PING_URL = "https://example.com/ping";
			const { config } = await loadConfigFromFile({
				path: join(project, "neon.ts"),
			});
			expect(() => assertFunctionEnv(config, "deploy")).not.toThrow();
		} finally {
			if (previous === undefined) delete process.env.PING_URL;
			else process.env.PING_URL = previous;
			rmSync(project, { recursive: true, force: true });
		}
	});

	it("copies a template without operations to index.ts", async () => {
		await run({ template: "hello", addToConfig: false });

		expect(read("functions/hello/index.ts")).toBe(
			readFileSync(
				join(FIXTURE_REGISTRY_DIR, "hello/functions/index.ts"),
				"utf8",
			),
		);
		expect(read("neon.ts")).toBe(renderNeonConfig([]));
	});

	describe("telemetry", () => {
		const official = () => ({ ...registry, official: true });

		it("records a template from the default registries for cli_command_success", async () => {
			await run({ template: "hello", registry: official() });

			expect(takeCommandSuccessExtras()).toEqual({ template: "hello" });
		});

		it("records the template when only the dependency install failed", async () => {
			const result = await run({
				template: "mailer",
				operations: ["send"],
				addToConfig: false,
				install: true,
				registry: official(),
				run: async () => ({
					ok: false,
					detail: "registry unreachable",
				}),
			});

			expect(result).toMatchObject({ install: "failed" });
			expect(takeCommandSuccessExtras()).toEqual({ template: "mailer" });
		});

		it("records no template from a registry that replaced the defaults", async () => {
			await run({ template: "hello" });

			expect(takeCommandSuccessExtras()).toEqual({});
		});

		it("records no template when the scaffold fails", async () => {
			await expect(
				run({ template: "nope", registry: official() }),
			).rejects.toThrow();
			mkdirSync(join(workspace, "functions/hello"), { recursive: true });
			writeFileSync(
				join(workspace, "functions/hello/index.ts"),
				"mine\n",
			);
			await expect(
				run({ template: "hello", registry: official() }),
			).rejects.toThrow(/--force/);

			expect(takeCommandSuccessExtras()).toEqual({});
		});
	});

	it("refuses to overwrite a differing file without --force", async () => {
		mkdirSync(join(workspace, "functions/hello"), { recursive: true });
		writeFileSync(join(workspace, "functions/hello/index.ts"), "mine\n");

		await expect(run({ template: "hello" })).rejects.toThrow(/--force/);
		expect(read("functions/hello/index.ts")).toBe("mine\n");
		expect(read("neon.ts")).toBe(renderNeonConfig([]));
	});

	it("refuses a slug neon.ts already declares, before writing anything", async () => {
		await run({ template: "hello" });
		rmSync(join(workspace, "functions"), { recursive: true });

		await expect(run({ template: "hello" })).rejects.toThrow(
			/already declares hello/,
		);
		expect(existsSync(join(workspace, "functions"))).toBe(false);
	});

	it("does not suggest --slug when a separate template's slugs are declared", async () => {
		await run({ template: "mailer", operations: ["send"] });
		rmSync(join(workspace, "functions"), { recursive: true });

		const error = await run({
			template: "mailer",
			operations: ["send"],
			slug: "mailer2",
		}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toMatch(
			/already declares mailsend\. The template sets these slugs/,
		);
		expect((error as Error).message).not.toContain("Pass --slug");
	});

	it("rejects an invalid --slug before reading the template", async () => {
		const load = vi.spyOn(registry, "load");

		await expect(
			run({ template: "hello", slug: "my-hello" }),
		).rejects.toThrow(
			'"my-hello" is not a valid function slug: use 1-20 lowercase letters and digits, no hyphens. Try "myhello".',
		);
		expect(load).not.toHaveBeenCalled();
	});

	it("warns when the slug derived from a long template id is shortened", async () => {
		const id = "handle-form-submissions";
		const dir = join(workspace, "registry");
		cpSync(join(FIXTURE_REGISTRY_DIR, "hello"), join(dir, id), {
			recursive: true,
		});
		writeFileSync(
			join(dir, id, "template.json"),
			JSON.stringify({
				id,
				title: "Form",
				description: "Long id.",
				layout: "router",
			}),
		);
		writeFileSync(
			join(dir, "registry.json"),
			JSON.stringify({
				templates: [
					{
						id,
						title: "Form",
						description: "Long id.",
						path: `${id}/template.json`,
						categories: ["first-party"],
					},
				],
			}),
		);
		const warning = vi.spyOn(log, "warning").mockImplementation(() => {});

		const result = await run({
			template: id,
			registry: await openRegistry({ kind: "dir", dir }),
		});

		expect(result).toMatchObject({
			functions: [{ slug: "handleformsubmission" }],
		});
		expect(warning).toHaveBeenCalledWith(
			expect.stringContaining("Pass --slug"),
			id,
			"handleformsubmission",
		);
	});

	it("does not warn when the template id fits the slug limit", async () => {
		const warning = vi.spyOn(log, "warning").mockImplementation(() => {});

		await run({ template: "hello" });

		expect(warning).not.toHaveBeenCalled();
	});

	it("summarises a scaffold in the bootstrap layout", async () => {
		const result = await run({ template: "hello", addToConfig: false });
		if (result.cancelled) throw new Error("unexpected cancel");

		expect(formatNewFunctionDone(result)).toBe(
			[
				"Function created.",
				"-----------------",
				"",
				"  Template   Hello (Neon)",
				"  Function   hello",
				"  Directory  functions/hello",
				"  Config     not added",
				"",
				"Next:",
				"  neon dev --source functions/hello/index.ts",
				"  neon functions deploy hello --src functions/hello/index.ts",
				"",
			].join("\n"),
		);
	});

	it("summarises dependencies, env and config without repeating Next:", async () => {
		const result = await run({ template: "mailer" });
		if (result.cancelled) throw new Error("unexpected cancel");
		const text = formatNewFunctionDone(result);

		expect(text).toMatch(/^Functions created\.\n-{18}\n/);
		expect(text).toContain("  Functions     mailsend, mailget\n");
		expect(text).toContain(
			"  Config        neon.ts updated: added functions.mailsend, added functions.mailget\n",
		);
		expect(text).toContain("  Dependencies  not installed\n");
		expect(text).toContain(
			"  Env           MAILER_API_KEY added to .env.example\n",
		);
		expect(text.match(/Next:/g)).toHaveLength(1);
		expect(text).not.toContain("`");
		expect(text).toMatch(
			/Next:\n {2}.*mailer-sdk@1\.2\.3\n {2}Set MAILER_API_KEY in \.env\.local \(neon dev loads it automatically\)\n {2}neon dev\n {2}neon config apply --env \.env\.local\n$/,
		);
	});

	it.each([
		[
			"newer",
			"^9.0.0",
			"9.1.0",
			"mailer-sdk 9.1.0 (the template has 1.2.3)",
		],
		["the same", "1.2.3", "1.2.3", "mailer-sdk 1.2.3"],
		[
			"not installed",
			"^9.0.0",
			undefined,
			"mailer-sdk ^9.0.0 (the template has 1.2.3)",
		],
		[
			"a URL, which can hold a token",
			"git+https://token@example.com/mailer.git",
			undefined,
			"mailer-sdk (the template has 1.2.3)",
		],
		[
			"a local one, whose range is no version",
			"workspace:*",
			undefined,
			"mailer-sdk (the template has 1.2.3)",
		],
	])("keeps a package that the project has: %s", async (_, declared, installed, kept) => {
		const manifest = JSON.stringify({
			devDependencies: { "mailer-sdk": declared },
		});
		writeFileSync(join(workspace, "package.json"), manifest);
		if (installed) install("mailer-sdk", installed);
		const calls: string[][] = [];
		const result = await run({
			template: "mailer",
			install: true,
			run: async (_pm, args) => {
				calls.push(args);
				return { ok: true };
			},
		});
		if (result.cancelled) throw new Error("unexpected cancel");
		expect(calls).toEqual([]);
		expect(read("package.json")).toBe(manifest);
		expect(result.dependencies).toEqual([]);
		expect(result.nextSteps.join()).not.toContain("mailer-sdk");
		expect(result.next.some((step) => / install$/.test(step))).toBe(
			installed === undefined,
		);
		expect(formatNewFunctionDone(result)).toContain(
			`  Kept       ${kept}\n`,
		);
	});

	it("installs into the package.json that it creates next to neon.ts, whatever the one above has", async () => {
		const app = join(workspace, "app");
		mkdirSync(app);
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({ dependencies: { "mailer-sdk": "^9.0.0" } }),
		);
		const calls: string[] = [];
		const options = {
			template: "mailer",
			cwd: app,
			run: async (_pm: string, args: string[]) => {
				calls.push(args.join(" "));
				return { ok: true as const };
			},
		};
		expect(await run({ ...options, install: false })).toMatchObject({
			dependencies: [],
		});
		rmSync(app, { recursive: true });
		mkdirSync(app);
		const result = await run({ ...options, install: true });
		expect(existsSync(join(app, "package.json"))).toBe(true);
		expect(result).toMatchObject({
			dependencies: ["mailer-sdk@1.2.3"],
			kept: [],
		});
		expect(calls.join("\n")).toContain("mailer-sdk@1.2.3");
	});

	it("keeps a package of the package.json that an install would change", async () => {
		const app = join(workspace, "app");
		mkdirSync(app);
		writeFileSync(join(app, "neon.ts"), read("neon.ts"));
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({ peerDependencies: { "mailer-sdk": "^9.0.0" } }),
		);
		const result = await run({ template: "mailer", cwd: app });
		expect(result).toMatchObject({
			dependencies: [],
			kept: [{ name: "mailer-sdk", version: "^9.0.0" }],
		});
	});

	it("keeps an older package too, and says how to upgrade it", async () => {
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({ dependencies: { "mailer-sdk": "^1.0.0" } }),
		);
		install("mailer-sdk", "1.0.4");
		const result = await run({ template: "mailer", install: true });
		if (result.cancelled) throw new Error("unexpected cancel");
		const step =
			/The template was made for a newer mailer-sdk\. If it fails: `?.* -E mailer-sdk@1\.2\.3/;
		expect(result.nextSteps.join("\n")).toMatch(step);
		const text = formatNewFunctionDone(result);
		expect(text).toContain(
			"  Kept       mailer-sdk 1.0.4 (the template has 1.2.3)\n",
		);
		expect(text).toMatch(step);
	});

	it("leaves installs to Next: without a terminal, even when it creates neon.ts", async () => {
		rmSync(join(workspace, "neon.ts"));
		const calls: string[][] = [];
		const result = await run({
			template: "hello",
			install: undefined,
			run: async (_pm, args) => {
				calls.push(args);
				return { ok: true };
			},
		});
		if (result.cancelled) throw new Error("unexpected cancel");

		expect(calls).toEqual([]);
		expect(result.install).toBe("skipped");
		expect(result.next[0]).toMatch(/@neon\/config @neon\/env$/);
		expect(formatNewFunctionDone(result)).toContain(
			"  Dependencies  not installed\n",
		);
	});

	it("installs the config packages and the template's dependencies when asked", async () => {
		rmSync(join(workspace, "neon.ts"));
		const calls: string[][] = [];
		const result = await run({
			template: "mailer",
			operations: ["send"],
			install: true,
			run: async (_pm, args) => {
				calls.push(args);
				writeFileSync(
					join(workspace, "package.json"),
					JSON.stringify({
						dependencies: { "@neon/config": "*", "@neon/env": "*" },
					}),
				);
				return { ok: true };
			},
		});
		if (result.cancelled) throw new Error("unexpected cancel");

		const configInstall = calls.find((args) =>
			args.includes("@neon/config"),
		);
		const templateInstall = calls.find((args) =>
			args.includes("mailer-sdk@1.2.3"),
		);
		expect(configInstall).not.toContain("-E");
		expect(templateInstall).toContain("-E");
		expect(calls.flat()).toEqual(
			expect.arrayContaining([
				"@neon/config",
				"@neon/env",
				"mailer-sdk@1.2.3",
			]),
		);
		expect(result.install).toBe("installed");
		expect(result.packages).toEqual([
			"@neon/config",
			"@neon/env",
			"mailer-sdk@1.2.3",
		]);
		expect(result.next.join("\n")).not.toMatch(/install|add /);
		const text = formatNewFunctionDone(result);
		expect(text.startsWith("Function created.\n")).toBe(true);
		expect(text).toContain(
			`  Dependencies  installed with ${result.packageManager}\n`,
		);
	});

	it("rejects an unknown operation and an unknown template", async () => {
		await expect(
			run({ template: "mailer", operations: ["nope"] }),
		).rejects.toThrow(/Unknown operation <redacted invalid value>/);
		await expect(run({ template: "nope" })).rejects.toThrow(
			/^Unknown function template <redacted invalid value> in .*\. Did you mean notes\? Available templates: hello, notes, mailer, uploads, digest, ticker, pinger, pyhello\.$/,
		);
	});

	describe("a Python template", () => {
		/** A stand-in for the CLI's pinned uv: it only has to report the pinned version. */
		const fakeUv = () => {
			const bin = join(workspace, "fake-uv");
			writeFileSync(
				bin,
				`#!/bin/sh\necho "uv ${PINNED_UV_VERSION} (test)"\n`,
			);
			chmodSync(bin, 0o755);
			vi.stubEnv("NEON_UV", bin);
			return bin;
		};

		it("copies the project and declares it with its runtime and entrypoint", async () => {
			rmSync(join(workspace, "neon.ts"));
			const calls: string[][] = [];
			const result = await run({
				template: "pyhello",
				run: async (_command, args) => {
					calls.push(args);
					return { ok: true };
				},
			});
			if (result.cancelled) throw new Error("unexpected cancel");

			expect(read("functions/pyhello/pyproject.toml")).toContain(
				'name = "pyhello"',
			);
			expect(read("functions/pyhello/main.py")).toBe(
				"from app import app\n",
			);
			expect(read("functions/pyhello/app/__init__.py")).toContain(
				"async def app",
			);
			expect(
				existsSync(join(workspace, "functions/pyhello/index.ts")),
			).toBe(false);
			expect(read("neon.ts")).toContain(
				[
					"    pyhello: {",
					'      name: "Python hello",',
					'      source: "./functions/pyhello",',
					'      runtime: "python314",',
					"    },",
				].join("\n"),
			);
			// main:app is what neon.ts defaults to, so it isn't written.
			expect(read("neon.ts")).not.toContain("entrypoint");
			// Creating neon.ts for a Python function installs no npm packages.
			expect(calls).toEqual([]);
			expect(result).toMatchObject({
				functions: [{ slug: "pyhello", source: "functions/pyhello" }],
				packages: [],
				install: "skipped",
			});
			// `neon dev` can't run a Python function yet, so only the deploy is suggested.
			expect(result.next).toEqual([
				"uv lock --directory functions/pyhello",
				"neon config apply",
			]);
		});

		it("locks the project with the CLI's uv as its install step", async () => {
			const uv = fakeUv();
			const calls: { command: string; args: string[]; cwd: string }[] =
				[];
			const result = await run({
				template: "pyhello",
				install: true,
				run: async (command, args, cwd) => {
					calls.push({ command, args, cwd });
					return { ok: true };
				},
			});
			if (result.cancelled) throw new Error("unexpected cancel");

			expect(calls).toEqual([
				{
					command: uv,
					args: ["lock"],
					cwd: join(workspace, "functions/pyhello"),
				},
			]);
			expect(result.install).toBe("installed");
			expect(result.next.join("\n")).not.toContain("uv lock");
			expect(formatNewFunctionDone(result)).toContain(
				"  Dependencies  locked with uv\n",
			);
		});

		it("says to lock by hand when uv lock fails", async () => {
			fakeUv();
			const result = await run({
				template: "pyhello",
				install: true,
				run: async () => ({ ok: false, detail: "no network" }),
			});
			if (result.cancelled) throw new Error("unexpected cancel");

			expect(result.install).toBe("failed");
			expect(result.nextSteps[0]).toBe(
				"Lock its dependencies: `uv lock --directory functions/pyhello` (a deploy needs uv.lock).",
			);
		});

		it("without neon.ts, says how to declare it", async () => {
			const result = await run({
				template: "pyhello",
				addToConfig: false,
			});
			if (result.cancelled) throw new Error("unexpected cancel");

			expect(result.next).toContain(
				"neon functions add pyhello --source functions/pyhello --entrypoint main:app -y",
			);
			expect(result.next.join("\n")).not.toContain("functions deploy");
		});

		it("without neon.ts, says to declare the template's env there", async () => {
			const dir = join(workspace, ".registry");
			cpSync(FIXTURE_REGISTRY_DIR, dir, { recursive: true });
			const manifest = join(dir, "pyhello/template.json");
			writeFileSync(
				manifest,
				JSON.stringify({
					...JSON.parse(readFileSync(manifest, "utf8")),
					environment: [
						{ name: "API_KEY", description: "The API key." },
					],
				}),
			);
			const result = await scaffoldFromTemplate({
				cwd: workspace,
				registry: await openRegistry({ kind: "dir", dir }),
				interactive: false,
				install: false,
				template: "pyhello",
				addToConfig: false,
			});
			if (result.cancelled) throw new Error("unexpected cancel");

			expect(result.nextSteps).toContain(
				"After adding it, declare API_KEY (The API key.) in its env in neon.ts, and set them in .env.local.",
			);
			expect(result.next.join("\n")).not.toContain("in your shell");
		});

		it("writes a neon.ts that loads and resolves", async () => {
			const packageRoot = fileURLToPath(
				new URL("../../", import.meta.url),
			);
			const project = mkdtempSync(
				join(
					packageRoot,
					"node_modules",
					".neon-functions-new-python-",
				),
			);
			try {
				writeFileSync(join(project, "neon.ts"), renderNeonConfig([]));
				await scaffoldFromTemplate({
					cwd: project,
					registry,
					interactive: false,
					install: false,
					template: "pyhello",
				});
				const { config } = await loadConfigFromFile({
					path: join(project, "neon.ts"),
				});
				// main:app is what neon.ts defaults to, so it isn't written, and the
				// function still resolves to it.
				expect(config.functions?.pyhello).toMatchObject({
					runtime: "python314",
					source: "./functions/pyhello",
				});
				expect(config.functions?.pyhello).not.toHaveProperty(
					"entrypoint",
				);
				expect(
					resolveConfig(config, {
						name: "main",
						exists: true,
					}).preview?.functions?.find((fn) => fn.slug === "pyhello"),
				).toMatchObject({
					runtime: "python314",
					entrypoint: "main:app",
				});
			} finally {
				rmSync(project, { recursive: true, force: true });
			}
		});
	});
});
