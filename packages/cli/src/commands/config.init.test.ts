import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "@neon/config";
import { loadConfigFromFile } from "@neon/config-runtime";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { hasNeonConfigFile } from "../project";
import { test } from "../test_utils/fixtures";
import { initCmd } from "./config";

/** Runs `fn` with PATH holding only stub executables named `bins`. */
const withPath = async <T>(
	bins: string[],
	fn: () => Promise<T>,
): Promise<T> => {
	const dir = mkdtempSync(join(tmpdir(), "neonctl-config-init-bin-"));
	for (const bin of bins) {
		writeFileSync(join(dir, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	}
	const originalPath = process.env.PATH;
	process.env.PATH = dir;
	try {
		return await fn();
	} finally {
		process.env.PATH = originalPath;
		rmSync(dir, { recursive: true, force: true });
	}
};

describe("config init", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-config-init-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	test("creates a starter neon.ts when the project has none", async () => {
		await initCmd({ cwd: workspace, install: false });

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain(
			'import { defineConfig } from "@neon/config/v1"',
		);
		expect(content).toContain("export default defineConfig({");
		expect(content).toContain("auth: false");
		expect(content).toContain('ttl: "7d"');
	});

	test("leaves an existing Neon config file untouched", async () => {
		const original = "export default { auth: true };\n";
		writeFileSync(join(workspace, "neon.ts"), original);

		await initCmd({ cwd: workspace, install: false });

		expect(readFileSync(join(workspace, "neon.ts"), "utf8")).toBe(original);
	});

	test("installs the missing config packages with the detected package manager", async () => {
		const calls: { cmd: string; args: string[]; cwd: string }[] = [];

		await initCmd({
			cwd: workspace,
			install: true,
			run: (cmd, args, cwd) => {
				calls.push({ cmd, args, cwd });
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toHaveLength(1);
		// npm spells it `install`, pnpm/yarn/bun use `add` — assert on the packages,
		// which are the same regardless of the resolved package manager.
		expect(calls[0].args).toEqual(
			expect.arrayContaining(["@neon/config", "@neon/env"]),
		);
		expect(calls[0].cwd).toBe(workspace);
		expect(readFileSync(join(workspace, ".gitignore"), "utf8")).toBe(
			"node_modules/\n",
		);
	});

	test("appends node_modules/ to an existing .gitignore before installing", async () => {
		writeFileSync(join(workspace, ".gitignore"), "dist\n");

		await initCmd({
			cwd: workspace,
			run: () => Promise.resolve({ ok: true }),
		});

		expect(readFileSync(join(workspace, ".gitignore"), "utf8")).toBe(
			"dist\nnode_modules/\n",
		);
	});

	test("does not duplicate an existing node_modules gitignore entry", async () => {
		writeFileSync(join(workspace, ".gitignore"), "node_modules\ndist\n");

		await initCmd({
			cwd: workspace,
			run: () => Promise.resolve({ ok: true }),
		});

		expect(readFileSync(join(workspace, ".gitignore"), "utf8")).toBe(
			"node_modules\ndist\n",
		);
	});

	test("installs with the package manager the project uses, not the one that invoked us", async () => {
		// yarn on purpose: this repo and its test runner are both pnpm, so a pnpm
		// lockfile here would pass even if the cwd never reached the resolver.
		writeFileSync(join(workspace, "yarn.lock"), "");
		const calls: { cmd: string; args: string[] }[] = [];

		await initCmd({
			cwd: workspace,
			install: true,
			run: (cmd, args) => {
				calls.push({ cmd, args });
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].cmd).toBe("yarn");
		expect(calls[0].args[0]).toBe("add");
	});

	test("installs with npm in a project with bun.lockb and package-lock.json on a machine without bun", async () => {
		writeFileSync(join(workspace, "bun.lockb"), "");
		writeFileSync(join(workspace, "package-lock.json"), "");
		const bin = mkdtempSync(join(tmpdir(), "neonctl-config-init-bin-"));
		writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const originalPath = process.env.PATH;
		process.env.PATH = bin;
		const calls: { cmd: string; args: string[] }[] = [];

		try {
			await initCmd({
				cwd: workspace,
				install: true,
				requireInstall: true,
				run: (cmd, args) => {
					calls.push({ cmd, args });
					return Promise.resolve({ ok: true });
				},
			});
		} finally {
			process.env.PATH = originalPath;
			rmSync(bin, { recursive: true, force: true });
		}

		expect(calls).toEqual([
			{ cmd: "npm", args: ["install", "@neon/config", "@neon/env"] },
		]);
	});

	test("adds to the root of a pnpm workspace with -w, and prints the same command", async () => {
		writeFileSync(
			join(workspace, "pnpm-workspace.yaml"),
			"packages:\n  - apps/*\n",
		);
		writeFileSync(join(workspace, "pnpm-lock.yaml"), "");
		const calls: { cmd: string; args: string[] }[] = [];

		const failed = await initCmd({
			cwd: workspace,
			install: true,
			requireInstall: true,
			run: (cmd, args) => {
				calls.push({ cmd, args });
				return Promise.resolve({ ok: false, detail: "exit code 1" });
			},
		}).catch((error: unknown) => error);

		expect(calls).toEqual([
			{ cmd: "pnpm", args: ["add", "-w", "@neon/config", "@neon/env"] },
		]);
		expect(failed).toMatchObject({
			command: expect.stringMatching(
				/ && pnpm add -w @neon\/config @neon\/env$/,
			),
		});
	});

	test("only installs the packages that aren't already declared", async () => {
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({
				dependencies: { "@neon/config": "^0.8.1" },
			}),
		);
		const calls: string[][] = [];

		await initCmd({
			cwd: workspace,
			install: true,
			run: (_cmd, args) => {
				calls.push(args);
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain("@neon/env");
		expect(calls[0]).not.toContain("@neon/config");
	});

	test("does nothing to install when both packages are already declared", async () => {
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({
				dependencies: {
					"@neon/config": "^0.8.1",
					"@neon/env": "^0.8.1",
				},
			}),
		);
		const calls: string[][] = [];

		await initCmd({
			cwd: workspace,
			run: (_cmd, args) => {
				calls.push(args);
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toHaveLength(0);
	});

	test("--no-install scaffolds but never runs an installer", async () => {
		const calls: string[][] = [];

		await initCmd({
			cwd: workspace,
			install: false,
			run: (_cmd, args) => {
				calls.push(args);
				return Promise.resolve({ ok: true });
			},
		});

		expect(calls).toHaveLength(0);
		expect(existsSync(join(workspace, "neon.ts"))).toBe(true);
		expect(existsSync(join(workspace, ".gitignore"))).toBe(false);
		expect(existsSync(join(workspace, "package.json"))).toBe(false);
	});

	test("creates package.json before installing so a parent's package.json is never the target", async () => {
		writeFileSync(join(workspace, "package.json"), "");
		const app = join(workspace, "app");
		mkdirSync(app);

		await initCmd({ cwd: app, run: () => Promise.resolve({ ok: true }) });

		expect(readFileSync(join(app, "package.json"), "utf8")).toBe("{}\n");
		expect(readFileSync(join(workspace, "package.json"), "utf8")).toBe("");
		const prefix = execFileSync("npm", ["prefix"], {
			cwd: app,
			encoding: "utf8",
		}).trim();
		expect(realpathSync(prefix)).toBe(realpathSync(app));
	});

	test("the install command it prints changes into the project directory", async () => {
		const failed = withPath(["npm"], () =>
			initCmd({
				cwd: workspace,
				requireInstall: true,
				packageManager: "npm",
				run: () =>
					Promise.resolve({ ok: false, detail: "exit code 1" }),
			}),
		);

		await expect(failed).rejects.toMatchObject({
			message:
				"Could not install the Neon dependencies with npm (exit code 1).",
			command: expect.stringMatching(
				/^cd \S*neonctl-config-init-\S+ && npm install @neon\/config @neon\/env$/,
			),
			hint: undefined,
		});
	});

	test("after npm ERESOLVE, the retry it prints adds --force and says why", async () => {
		const runs: string[][] = [];
		const failed = initCmd({
			cwd: workspace,
			requireInstall: true,
			packageManager: "npm",
			run: (_pm, args) => {
				runs.push(args);
				return Promise.resolve({ ok: false, detail: "ERESOLVE" });
			},
		});

		await expect(failed).rejects.toMatchObject({
			message:
				"Could not install the Neon dependencies with npm (ERESOLVE).",
			detail: "ERESOLVE",
			command: expect.stringMatching(
				/ && npm install --force @neon\/config @neon\/env$/,
			),
			hint: expect.stringContaining("peer dependency conflict"),
		});
		expect(runs).toHaveLength(1);
		expect(runs[0]).not.toContain("--force");
	});

	test("retries once after a transient npm network error and succeeds", async () => {
		const runs: string[][] = [];
		await initCmd({
			cwd: workspace,
			requireInstall: true,
			packageManager: "npm",
			run: (_pm, args) => {
				runs.push(args);
				if (runs.length === 1) {
					return Promise.resolve({ ok: false, detail: "ECONNRESET" });
				}
				return Promise.resolve({ ok: true });
			},
		});

		expect(runs).toHaveLength(2);
		expect(runs[0]).toEqual(["install", "@neon/config", "@neon/env"]);
		expect(runs[1]).toEqual(runs[0]);
	});

	test("fails after retrying once when a transient network error persists", async () => {
		const runs: string[][] = [];
		const failed = initCmd({
			cwd: workspace,
			requireInstall: true,
			packageManager: "npm",
			run: (_pm, args) => {
				runs.push(args);
				return Promise.resolve({ ok: false, detail: "ECONNRESET" });
			},
		});

		await expect(failed).rejects.toMatchObject({
			message:
				"Could not install the Neon dependencies with npm (ECONNRESET).",
			detail: "ECONNRESET",
		});
		expect(runs).toHaveLength(2);
	});

	// A script under pnpm can run npm, so pnpm's install can report npm's code.
	test.each([
		"ERR_PNPM_PEER_DEP_ISSUES",
		"ERESOLVE",
	])("after pnpm %s, the retry stays the plain command", async (detail) => {
		const failed = withPath(["npm", "pnpm"], () =>
			initCmd({
				cwd: workspace,
				requireInstall: true,
				packageManager: "pnpm",
				run: () => Promise.resolve({ ok: false, detail }),
			}),
		);

		await expect(failed).rejects.toMatchObject({
			command: expect.stringMatching(
				/ && pnpm add @neon\/config @neon\/env$/,
			),
			hint: undefined,
		});
	});

	// cmd.exe runs the install on Windows, so a missing manager exits non-zero there.
	test.each([
		"spawn ENOENT",
		"exit code 1",
	])("after %s with pnpm not on PATH, the hint names the PATH and npm install -g pnpm", async (detail) => {
		const failed = withPath(["npm"], () =>
			initCmd({
				cwd: workspace,
				requireInstall: true,
				packageManager: "pnpm",
				run: () => Promise.resolve({ ok: false, detail }),
			}),
		);

		await expect(failed).rejects.toMatchObject({
			message: `Could not install the Neon dependencies with pnpm (${detail}).`,
			detail,
			command: expect.stringMatching(
				/ && pnpm add @neon\/config @neon\/env$/,
			),
			hint: "pnpm is not on PATH. If pnpm is installed, add its directory to PATH in the shell that runs this command: installers often add it only in ~/.zshrc or ~/.bashrc, which non-interactive shells skip. Otherwise install it with `npm install -g pnpm`.",
		});
	});

	test("with yarn not on PATH, the hint names no install command", async () => {
		const failed = withPath(["npm"], () =>
			initCmd({
				cwd: workspace,
				requireInstall: true,
				packageManager: "yarn",
				run: () =>
					Promise.resolve({ ok: false, detail: "spawn ENOENT" }),
			}),
		);

		await expect(failed).rejects.toMatchObject({
			hint: expect.stringMatching(
				/^yarn is not on PATH\. .* Otherwise install yarn\.$/,
			),
		});
	});

	test("the warning after a missing package manager names it", async () => {
		const warnings: string[] = [];
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockImplementation((chunk: string | Uint8Array) => {
				warnings.push(String(chunk));
				return true;
			});
		try {
			await withPath(["npm"], () =>
				initCmd({
					cwd: workspace,
					packageManager: "bun",
					run: () =>
						Promise.resolve({ ok: false, detail: "spawn ENOENT" }),
				}),
			);
		} finally {
			stderr.mockRestore();
		}

		const warning = warnings.join("");
		expect(warning).toContain("bun is not on PATH.");
		expect(warning).toContain("`npm install -g bun`");
		expect(warning).toContain("Run by hand: cd ");
	});

	test("the warning after npm ERESOLVE names the --force retry", async () => {
		const warnings: string[] = [];
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockImplementation((chunk: string | Uint8Array) => {
				warnings.push(String(chunk));
				return true;
			});
		try {
			await initCmd({
				cwd: workspace,
				packageManager: "npm",
				run: () => Promise.resolve({ ok: false, detail: "ERESOLVE" }),
			});
		} finally {
			stderr.mockRestore();
		}

		const warning = warnings.join("");
		expect(warning).toContain("peer dependency conflict");
		expect(warning).toContain("npm install --force @neon/config @neon/env");
	});

	test("leaves an existing package.json as is", async () => {
		const original = '{ "name": "app", "type": "module" }\n';
		writeFileSync(join(workspace, "package.json"), original);

		await initCmd({
			cwd: workspace,
			run: () => Promise.resolve({ ok: true }),
		});

		expect(readFileSync(join(workspace, "package.json"), "utf8")).toBe(
			original,
		);
	});

	test("--services declares the selected services and scaffolds the function source", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			services: ["auth", "functions"],
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("auth: true");
		expect(content).toContain(
			'hello: { name: "Hello World", source: "./hello.ts" }',
		);
		expect(content).not.toContain("aiGateway");
		expect(readFileSync(join(workspace, "hello.ts"), "utf8")).toBe(
			`export default async function hello(): Promise<Response> {
  return new Response("Hello from Neon Functions");
}
`,
		);
	});

	test("--services realtime writes preview.realtime: true", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			services: ["realtime"],
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("preview: {\n    realtime: true,");
		expect(content).toContain("auth: false");
	});

	test("--services search writes search: true", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			services: ["search"],
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("  auth: false,\n  search: true,\n");
	});

	test("--services search refuses a project whose @neon/config predates it", async () => {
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
			initCmd({ cwd: workspace, install: false, services: ["search"] }),
		).rejects.toThrow("The project's @neon/config predates `search`");
		expect(existsSync(join(workspace, "neon.ts"))).toBe(false);
	});

	test("--services object-storage declares the bucket with its default visibility", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			services: ["object-storage"],
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain('uploads: { access: "private" }');
		// Object storage needs no source file, unlike functions.
		expect(existsSync(join(workspace, "hello.ts"))).toBe(false);
	});

	test("--services data-api declares the Data API and Auth", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			services: ["data-api"],
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("auth: true");
		expect(content).toContain("dataApi: true");
		expect(content).not.toContain("preview");
	});

	test("--services storage still works, and says what to type instead", async () => {
		// `storage` was the canonical name before the vocabulary was unified across the
		// CLI's services flags. Anyone who scripted it keeps working; the warning is what
		// stops it quietly becoming a second spelling.
		const warnings: string[] = [];
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockImplementation((chunk: string | Uint8Array) => {
				warnings.push(String(chunk));
				return true;
			});
		try {
			await initCmd({
				cwd: workspace,
				install: false,
				services: ["storage"],
			});
		} finally {
			stderr.mockRestore();
		}

		expect(readFileSync(join(workspace, "neon.ts"), "utf8")).toContain(
			'uploads: { access: "private" }',
		);
		expect(warnings.join("")).toContain(
			'"storage" is the old name for "object-storage"',
		);
	});

	test("--services accepts the flag repeated, like every other services flag", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			services: ["auth", "ai-gateway"],
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("auth: true");
		expect(content).toContain("aiGateway: true");
	});

	test("--services postgres writes the same file as a non-interactive run", async () => {
		const bare = mkdtempSync(join(tmpdir(), "neonctl-config-init-bare-"));
		try {
			await initCmd({
				cwd: workspace,
				install: false,
				services: ["postgres"],
			});
			await initCmd({ cwd: bare, install: false });

			expect(readFileSync(join(workspace, "neon.ts"), "utf8")).toBe(
				readFileSync(join(bare, "neon.ts"), "utf8"),
			);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});

	test("an unknown service fails before anything is written", async () => {
		await expect(
			initCmd({
				cwd: workspace,
				install: false,
				services: ["auth,vectors"],
			}),
		).rejects.toThrow(/Unknown service <redacted invalid value>/);

		expect(existsSync(join(workspace, "neon.ts"))).toBe(false);
	});

	test("the picker chooses the services when --services is omitted", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			pickServices: () => Promise.resolve(["ai-gateway"]),
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("aiGateway: true");
		expect(content).toContain("auth: false");
	});

	test("an empty selection falls back to the starter policy", async () => {
		await initCmd({
			cwd: workspace,
			install: false,
			pickServices: () => Promise.resolve([]),
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("auth: false");
		expect(content).not.toContain("preview");
	});

	test("never prompts when the project already has a neon.ts", async () => {
		writeFileSync(join(workspace, "neon.ts"), "export default {};\n");
		let picked = 0;

		await initCmd({
			cwd: workspace,
			install: false,
			pickServices: () => {
				picked += 1;
				return Promise.resolve(["auth"]);
			},
		});

		expect(picked).toBe(0);
	});

	test("leaves an existing hello.ts untouched", async () => {
		const original = "export default { async fetch() {} };\n";
		writeFileSync(join(workspace, "hello.ts"), original);

		await initCmd({
			cwd: workspace,
			install: false,
			services: ["functions"],
		});

		expect(readFileSync(join(workspace, "hello.ts"), "utf8")).toBe(
			original,
		);
		expect(readFileSync(join(workspace, "neon.ts"), "utf8")).toContain(
			'source: "./hello.ts"',
		);
	});

	// A scaffold that renders the right string but doesn't *load* is still broken:
	// `defineConfig` validates at module-eval time, so an unknown key or a bad function slug
	// only surfaces when `config plan` imports the file. Scaffold each variant for real and
	// load it through the same loader the CLI uses.
	//
	// The temp project lives under the package's own `node_modules` so jiti resolves
	// `@neon/config/v1` by walking up exactly as it would in a user's project — and so a
	// directory left behind by a crashed run can never be committed.
	test("every scaffolded policy loads and resolves", async () => {
		const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
		const cases: {
			services: string[];
			expected: Record<string, unknown>;
		}[] = [
			{
				services: ["postgres"],
				expected: {
					authEnabled: false,
					dataApiEnabled: false,
					aiGateway: false,
					functions: [],
					buckets: [],
				},
			},
			{
				services: ["auth"],
				expected: {
					authEnabled: true,
					dataApiEnabled: false,
					aiGateway: false,
					functions: [],
					buckets: [],
				},
			},
			{
				services: ["data-api"],
				expected: {
					authEnabled: true,
					dataApiEnabled: true,
					aiGateway: false,
					functions: [],
					buckets: [],
				},
			},
			{
				services: ["auth,ai-gateway,functions,object-storage"],
				expected: {
					authEnabled: true,
					dataApiEnabled: false,
					aiGateway: true,
					functions: ["hello:./hello.ts"],
					buckets: ["uploads:private"],
				},
			},
		];

		for (const { services, expected } of cases) {
			const project = mkdtempSync(
				join(packageRoot, "node_modules", ".neon-config-init-"),
			);
			try {
				await initCmd({ cwd: project, install: false, services });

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
					aiGateway: resolved.preview?.aiGatewayEnabled ?? false,
					functions: (resolved.preview?.functions ?? []).map(
						(fn) => `${fn.slug}:${fn.source}`,
					),
					buckets: (resolved.preview?.buckets ?? []).map(
						(bucket) => `${bucket.name}:${bucket.access}`,
					),
				}).toEqual(expected);
				// The starter policy's branch closure is part of what has to survive loading.
				expect(resolved.ttlSeconds).toBe(7 * 24 * 60 * 60);
			} finally {
				rmSync(project, { recursive: true, force: true });
			}
		}
	});

	test("hasNeonConfigFile detects each supported config filename", () => {
		expect(hasNeonConfigFile(workspace)).toBe(false);
		for (const name of ["neon.ts", "neon.mts", "neon.js", "neon.mjs"]) {
			rmSync(join(workspace, "neon.ts"), { force: true });
			rmSync(join(workspace, name), { force: true });
			writeFileSync(join(workspace, name), "export default {};\n");
			expect(hasNeonConfigFile(workspace)).toBe(true);
			rmSync(join(workspace, name), { force: true });
		}
		expect(hasNeonConfigFile(workspace)).toBe(false);
	});

	// End-to-end: `config init` must run with NO auth and NO network — it only
	// scaffolds locally. Pointing the CLI at an unreachable host proves that
	// neither the global auth middleware nor `fillSingleProject` reached out (a
	// regression in either offline guard would turn this into a connection error).
	test("runs offline end to end and scaffolds into the working directory", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["config", "init", "--no-install"], {
			unreachableHost: true,
			code: 0,
			cwd: workspace,
		});

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("@neon/config/v1");
	});

	// `--services` must reach the scaffolder through yargs, and must stay offline:
	// selecting the AI Gateway does not check the account's plan (init has no API client).
	test("--services runs offline end to end", async ({ testCliCommand }) => {
		await testCliCommand(
			[
				"config",
				"init",
				"--no-install",
				"--services",
				"ai-gateway,storage",
			],
			{ unreachableHost: true, code: 0, cwd: workspace },
		);

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("aiGateway: true");
		expect(content).toContain('uploads: { access: "private" }');
	});

	test("--services accepts the space-joined list PowerShell passes for an unquoted a,b", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"config",
				"init",
				"--no-install",
				"--services",
				"ai-gateway storage",
			],
			{
				unreachableHost: true,
				code: 0,
				cwd: workspace,
				snapshot: false,
			},
		);

		const content = readFileSync(join(workspace, "neon.ts"), "utf8");
		expect(content).toContain("aiGateway: true");
		expect(content).toContain('uploads: { access: "private" }');
	});

	test("--services realtime runs offline end to end", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["config", "init", "--no-install", "--services", "realtime"],
			{
				unreachableHost: true,
				code: 0,
				cwd: workspace,
				snapshot: false,
			},
		);

		expect(readFileSync(join(workspace, "neon.ts"), "utf8")).toContain(
			"preview: {\n    realtime: true,",
		);
	});
});
