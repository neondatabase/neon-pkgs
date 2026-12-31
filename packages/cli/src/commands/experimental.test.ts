import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn as spawnPty } from "node-pty";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { APP_MESSAGE, MODE_MESSAGE } from "../init/copy.js";

const CLI = join(process.cwd(), "dist/cli.js");
const FLAG = { NEON_EXPERIMENTAL: "1" };

let root: string;
let cwd: string;
let manifest: string;

const write = (path: string, content: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-experimental-"));
	cwd = join(root, "work");
	mkdirSync(cwd);
	const templates = join(root, "templates");
	for (const id of ["app", "app-external"]) {
		write(join(templates, id, "package.json"), `{ "name": "${id}" }\n`);
	}
	write(join(templates, "app/src/index.ts"), "export {};\n");
	write(join(templates, "app/bin/run.sh"), "#!/bin/sh\n");
	chmodSync(join(templates, "app/bin/run.sh"), 0o755);
	write(join(templates, "app/node_modules/dep/index.js"), "");
	write(join(templates, "app/.neon"), '{ "projectId": "another-project" }\n');
	write(join(templates, "app/.env.local"), "DATABASE_URL=another-branch\n");
	write(join(templates, "app/.env.prod"), "DATABASE_URL=another-branch\n");
	write(join(templates, "app/.env.example"), "DATABASE_URL=\n");
	manifest = join(templates, "templates.yaml");
	writeFileSync(
		manifest,
		`templates:
  - id: app
    title: Full-stack app
    description: Frontend and API.
    source: { path: ./app }
  - id: app-external
    title: Full-stack app, external frontend
    description: API only.
    source: { path: ./app-external }
`,
	);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const childEnv = (extra: Record<string, string>) => ({
	PATH: process.env.PATH ?? "",
	HOME: root,
	USERPROFILE: root,
	XDG_CONFIG_HOME: join(root, ".config"),
	CODEX_HOME: join(root, ".codex"),
	NO_COLOR: "1",
	NO_UPDATE_NOTIFIER: "1",
	NEON_BOOTSTRAP_MANIFEST_URL: pathToFileURL(manifest).href,
	...extra,
});

const run = (args: string[], extra: Record<string, string> = {}) => {
	const { status, stdout, stderr } = spawnSync(
		process.execPath,
		[CLI, "--no-analytics", ...args],
		{ cwd, encoding: "utf8", env: childEnv({ CI: "true", ...extra }) },
	);
	return { code: status, stdout, stderr };
};

const openTerminal = (args: string[], extra: Record<string, string>) => {
	const spawnHelper = join(
		process.cwd(),
		"node_modules/node-pty/prebuilds",
		`${process.platform}-${process.arch}`,
		"spawn-helper",
	);
	if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755);
	let output = "";
	const term = spawnPty(process.execPath, [CLI, ...args, "--no-analytics"], {
		name: "xterm-256color",
		cols: 120,
		rows: 40,
		cwd,
		env: childEnv(extra),
	});
	const exited = new Promise<number>((resolve) => {
		term.onExit(({ exitCode }) => resolve(exitCode));
	});
	term.onData((chunk) => {
		output += chunk;
	});
	const text = () => stripAnsi(output);
	return {
		text,
		exited,
		write: (input: string) => term.write(input),
		waitFor: (expected: string) =>
			expect
				.poll(text, { timeout: 15_000, interval: 50 })
				.toContain(expected),
		close: async () => {
			term.kill();
			await exited;
		},
	};
};

describe("without NEON_EXPERIMENTAL", { timeout: 60_000 }, () => {
	test("neon verify answers like any unknown command", () => {
		const named = (command: string, args: string[]) => {
			const { code, stdout, stderr } = run([command, ...args]);
			return [code, stdout, stderr.split(command).join("<command>")];
		};
		for (const args of [[], ["--help"], ["--migration"]]) {
			expect(named("verify", args)).toEqual(named("zzzzzz", args));
		}
	});

	test("help differs from the flagged help only by the verify command", () => {
		const { stdout } = run(["--help"]);
		const flagged = run(["--help"], FLAG).stdout;
		expect(stdout).not.toContain("neon verify");
		const added = flagged
			.split("\n")
			.filter((line) => !stdout.split("\n").includes(line));
		expect(flagged.replace(`${added.join("\n")}\n`, "")).toBe(stdout);
		expect(added[0]).toBe("neon verify");
		for (const command of ["bootstrap", "init"]) {
			expect(run([command, "--help"], FLAG)).toEqual(
				run([command, "--help"]),
			);
		}
	});

	// Recorded from neon@9.22.5, the last release before these templates existed.
	test("app templates are unknown, and a file: manifest is ignored", () => {
		for (const id of ["app", "app-external"]) {
			expect(run(["bootstrap", "my-app", "--template", id])).toEqual({
				code: 1,
				stdout: "",
				stderr: "ERROR: Unknown template <redacted invalid value>. Available templates: hono, ai-sdk, mastra.\n",
			});
		}
		expect(readdirSync(cwd)).toEqual([]);
	});

	test("--list-templates ignores a file manifest", () => {
		const { code, stdout } = run([
			"bootstrap",
			"--list-templates",
			"--output",
			"json",
		]);
		expect(code).toBe(0);
		const listed: unknown = JSON.parse(stdout);
		expect(listed).toMatchObject([
			{ id: "hono" },
			{ id: "ai-sdk" },
			{ id: "mastra" },
		]);
	});

	test("init in an empty directory starts at the setup picker", async () => {
		const term = openTerminal(["init"], {});
		try {
			await term.waitFor(MODE_MESSAGE);
			expect(term.text()).not.toContain(APP_MESSAGE);
		} finally {
			await term.close();
		}
	});
});

describe("neon bootstrap with NEON_EXPERIMENTAL=1", { timeout: 60_000 }, () => {
	test("copies a template from a file manifest without local state", () => {
		const { code, stderr } = run(
			["bootstrap", "my-app", "--template", "app"],
			FLAG,
		);
		expect(code, stderr).toBe(0);
		const app = join(cwd, "my-app");
		expect(readdirSync(app).sort()).toEqual([
			".env.example",
			"bin",
			"package.json",
			"src",
		]);
		expect(readFileSync(join(app, "src/index.ts"), "utf8")).toBe(
			"export {};\n",
		);
		expect(spawnSync(join(app, "bin/run.sh")).status).toBe(0);
	});

	test.each([
		"../../work",
		"/etc/hosts",
	])("refuses a template with a link to %s", (target) => {
		symlinkSync(target, join(root, "templates/app/outside"));
		const { code, stderr } = run(
			["bootstrap", "my-app", "--template", "app"],
			FLAG,
		);
		expect(stderr).toContain(
			"ERROR: The template has a link that is absolute or leads outside its directory.\n",
		);
		expect(code).toBe(1);
		expect(readdirSync(cwd)).toEqual([]);
	});

	test("lists the setup script of a template in the next steps", () => {
		const bootstrap = (template: string) => {
			const { code, stdout, stderr } = run(
				["bootstrap", template, "--template", template],
				FLAG,
			);
			expect(code, stderr).toBe(0);
			return stdout.slice(stdout.indexOf("Next"));
		};
		write(
			join(root, "templates/app/package.json"),
			'{ "name": "app", "scripts": { "setup": "node setup.js" } }\n',
		);
		expect(bootstrap("app")).toMatch(
			/ install\n\s*neon link\n\s*\w+ run setup\n/,
		);
		expect(bootstrap("app-external")).not.toContain("setup");
	});

	test("lists the templates the manifest names", () => {
		const { stdout } = run(["bootstrap", "--list-templates"], FLAG);
		expect(stdout).toBe(
			"app — Frontend and API.\napp-external — API only.\n",
		);
	});

	test.each([
		[
			"",
			'Template "app" has no public source yet. Set NEON_BOOTSTRAP_MANIFEST_URL to a manifest that lists it.',
		],
		[
			"file:///does/not/exist.yaml",
			"Can't read the manifest set in NEON_BOOTSTRAP_MANIFEST_URL: ENOENT.",
		],
		[
			"http://127.0.0.1:9/templates.yaml",
			"Can't read the manifest set in NEON_BOOTSTRAP_MANIFEST_URL: the server did not respond.",
		],
	])("fails before writing when the manifest is %j", (url, message) => {
		const { code, stderr } = run(
			["bootstrap", "my-app", "--template", "app"],
			{ ...FLAG, NEON_BOOTSTRAP_MANIFEST_URL: url },
		);
		expect(stderr).toBe(`ERROR: ${message}\n`);
		expect(code).toBe(1);
		expect(readdirSync(cwd)).toEqual([]);
	});

	test("names the template a manifest does not list", () => {
		writeFileSync(manifest, "templates: []\n");
		const { code, stderr } = run(
			["bootstrap", "my-app", "--template", "app-external"],
			FLAG,
		);
		expect(stderr).toBe(
			'ERROR: The manifest set in NEON_BOOTSTRAP_MANIFEST_URL does not list template "app-external".\n',
		);
		expect(code).toBe(1);
	});

	describe("a template with a package-lock.json", () => {
		const lockfiles = (dir: string) =>
			readdirSync(dir).filter((name) => /lock/.test(name));
		const bootstrap = (dir: string, agent: string, ...args: string[]) => {
			const { code, stdout, stderr } = run(
				["bootstrap", dir, "--template", "app", ...args],
				{ ...FLAG, npm_config_user_agent: agent },
			);
			expect(code, stderr).toBe(0);
			return { next: stdout.slice(stdout.indexOf("Next")), stderr };
		};

		beforeEach(() => {
			write(
				join(root, "templates/app/package.json"),
				'{ "name": "app", "scripts": { "setup": "node setup.js" } }\n',
			);
			write(join(root, "templates/app/package-lock.json"), "{}\n");
		});

		test.each([
			["npx", "npm/11.0.0 node/v24.0.0", "npm", true],
			["pnpm dlx", "pnpm/11.1.2 npm/? node/v24.0.0", "pnpm", false],
			["bunx", "bun/1.4.4 npm/? node/v24.0.0", "bun", false],
			["a global neon", "", "npm", true],
		])("goes by %s", (_, agent, pm, keepsLockfile) => {
			const { next, stderr } = bootstrap("my-app", agent);
			expect(next).toContain(`  ${pm} install\n`);
			expect(next).toContain(`  ${pm} run setup\n`);
			expect(lockfiles(join(cwd, "my-app"))).toEqual(
				keepsLockfile ? ["package-lock.json"] : [],
			);
			expect(stderr.includes("Removed the template's")).toBe(
				!keepsLockfile,
			);
		});

		test("goes by the repository around the app before the tool that started it", () => {
			mkdirSync(join(cwd, ".git"));
			write(join(cwd, "pnpm-lock.yaml"), "");
			const { next } = bootstrap("my-app", "npm/11.0.0");
			expect(next).toContain("  pnpm install\n");
			expect(lockfiles(join(cwd, "my-app"))).toEqual([]);
			expect(lockfiles(cwd)).toEqual(["pnpm-lock.yaml"]);
		});

		test("removes only the lockfile that the template brought", () => {
			write(join(cwd, "my-app/bun.lock"), "");
			write(join(cwd, "my-app/yarn.lock"), "");
			write(
				join(cwd, "my-app/package.json"),
				'{ "packageManager": "bun@1.4.4" }',
			);
			const { next } = bootstrap("my-app", "npm/11.0.0", "--force");
			expect(next).toContain("  bun install\n");
			expect(lockfiles(join(cwd, "my-app")).sort()).toEqual([
				"bun.lock",
				"yarn.lock",
			]);
		});

		test("finds the repository through a link to a directory in it", () => {
			mkdirSync(join(root, "repo/.git"), { recursive: true });
			mkdirSync(join(root, "repo/packages"));
			write(join(root, "repo/pnpm-lock.yaml"), "");
			symlinkSync(join(root, "repo/packages"), join(cwd, "alias"));
			const { next } = bootstrap("alias/my-app", "npm/11.0.0");
			expect(next).toContain("  pnpm install\n");
		});

		test("keeps lockfiles that somebody writes while the prompts wait", async () => {
			const bin = join(root, "bin");
			write(join(bin, "pnpm"), "#!/bin/sh\n");
			chmodSync(join(bin, "pnpm"), 0o755);
			const term = openTerminal(
				[
					"bootstrap",
					"my-app",
					"--template",
					"app",
					"--no-git",
					"--no-link",
					"--no-agent-setup",
				],
				{
					...FLAG,
					npm_config_user_agent: "pnpm/11.1.2",
					PATH: `${bin}:${process.env.PATH ?? ""}`,
				},
			);
			try {
				await term.waitFor("Install dependencies with pnpm?");
				write(join(cwd, "my-app/yarn.lock"), "");
				write(join(cwd, "my-app/package-lock.json"), "{ }\n");
				term.write("\r");
				expect(await term.exited).toBe(0);
				expect(lockfiles(join(cwd, "my-app")).sort()).toEqual([
					"package-lock.json",
					"yarn.lock",
				]);
			} finally {
				await term.close();
			}
		});

		test("goes by the one that is picked when nothing else says", async () => {
			const bin = join(root, "bin");
			for (const name of ["npm", "pnpm"]) {
				write(join(bin, name), "#!/bin/sh\n");
				chmodSync(join(bin, name), 0o755);
			}
			const term = openTerminal(
				[
					"bootstrap",
					"my-app",
					"--template",
					"app",
					"--no-git",
					"--no-link",
					"--no-agent-setup",
				],
				{ ...FLAG, PATH: `${bin}:${process.env.PATH ?? ""}` },
			);
			try {
				await term.waitFor("Install dependencies?");
				term.write("\r");
				await term.waitFor("Which package manager should we use?");
				term.write("\u001b[B\r");
				expect(await term.exited).toBe(0);
				expect(term.text()).toContain("installed with pnpm");
				expect(lockfiles(join(cwd, "my-app"))).toEqual([]);
			} finally {
				await term.close();
			}
		});
	});
});

describe("neon init with NEON_EXPERIMENTAL=1", { timeout: 60_000 }, () => {
	const NEXT = "neon bootstrap . --template app";

	test("creates the app in an empty directory", async () => {
		const term = openTerminal(
			["init", "--no-link", "--no-agent-setup"],
			FLAG,
		);
		try {
			await term.waitFor(APP_MESSAGE);
			term.write("\r");
			await term.waitFor("Install dependencies");
			term.write("n");
			await term.waitFor("Initialize a git repository?");
			term.write("n");
			expect(await term.exited).toBe(0);
			expect(term.text()).toContain("Project scaffolded.");
			expect(term.text()).not.toContain(MODE_MESSAGE);
			expect(readdirSync(cwd).sort()).toEqual([
				".env.example",
				"bin",
				"package.json",
				"src",
			]);
		} finally {
			await term.close();
		}
	});

	test("continues with setup when the app is declined", async () => {
		const term = openTerminal(["init"], FLAG);
		try {
			await term.waitFor(APP_MESSAGE);
			term.write("\x1b[B\r");
			await term.waitFor(MODE_MESSAGE);
			expect(readdirSync(cwd)).toEqual([]);
		} finally {
			await term.close();
		}
	});

	const quietCases: [string, Record<string, string>, string | undefined][] = [
		["the directory has files", {}, "README.md"],
		["a coding agent runs it", { CURSOR_AGENT: "1" }, undefined],
	];
	test.each(quietCases)(
		"does not ask when %s",
		async (_case, extra, file) => {
			if (file !== undefined) writeFileSync(join(cwd, file), "mine\n");
			const term = openTerminal(["init"], { ...FLAG, ...extra });
			try {
				await term.waitFor(MODE_MESSAGE);
				expect(term.text()).not.toContain(APP_MESSAGE);
			} finally {
				await term.close();
			}
		},
		20_000,
	);

	const NO_SETUP = [
		"init",
		"-y",
		"--no-link",
		"--no-config",
		"--no-agent-setup",
	];

	test("-y prints the bootstrap command only for an empty directory", () => {
		expect(run(NO_SETUP, FLAG).stdout).toContain(NEXT);
		expect(run(NO_SETUP).stdout).not.toContain(NEXT);
		writeFileSync(join(cwd, "README.md"), "mine\n");
		expect(run(NO_SETUP, FLAG).stdout).not.toContain(NEXT);
	});

	test.each([
		["no manifest is set", ""],
		["the manifest does not list app", "templates: []\n"],
		[
			"the template directory is missing",
			"templates: [{ id: app, title: App, description: App, source: { path: ./gone } }]\n",
		],
		[
			"the template is not a directory",
			"templates: [{ id: app, title: App, description: App, source: { path: ./templates.yaml } }]\n",
		],
	])("does not offer the app when %s", async (_case, content) => {
		const extra: Record<string, string> = { ...FLAG };
		if (content === "") extra.NEON_BOOTSTRAP_MANIFEST_URL = "";
		else writeFileSync(manifest, content);
		expect(run(NO_SETUP, extra).stdout).toBe(run(NO_SETUP).stdout);
		const term = openTerminal(["init"], extra);
		try {
			await term.waitFor(MODE_MESSAGE);
			expect(term.text()).not.toContain(APP_MESSAGE);
		} finally {
			await term.close();
		}
	});

	describe("the printed bootstrap command", () => {
		/** Adds the packages npm would, without the registry. */
		const NPM = `#!/usr/bin/env node
const fs = require("node:fs");
const [command, ...rest] = process.argv.slice(2);
const packages = rest.filter((arg) => arg.startsWith("@"));
if (packages.length > 0) {
	const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
	manifest.dependencies = Object.fromEntries(packages.map((name) => [name.replace(/(.)@.*$/, "$1"), "^9.0.0"]));
	fs.writeFileSync("package.json", JSON.stringify(manifest));
}
fs.mkdirSync("node_modules", { recursive: true });
fs.writeFileSync("package-lock.json", JSON.stringify({ packages }));
`;
		const init = (extra: Record<string, string> = {}) => {
			const { result, vars } = runInit(extra);
			expect(result.stdout).toContain(NEXT);
			return vars;
		};
		const runInit = (extra: Record<string, string> = {}) => {
			const bin = join(root, "bin");
			write(join(bin, "npm"), NPM);
			chmodSync(join(bin, "npm"), 0o755);
			const vars = {
				...FLAG,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				...extra,
			};
			const result = run(
				["init", "-y", "--no-link", "--no-agent-setup"],
				vars,
			);
			expect(result.code, result.stderr).toBe(0);
			return { result, vars };
		};
		const bootstrap = (vars: Record<string, string>, ...args: string[]) =>
			run(["bootstrap", ".", "--template", "app", ...args], vars);

		test.each([
			["a person", {}],
			["a coding agent", { CURSOR_AGENT: "1" }],
		])("adds the app to what init wrote for %s", (_who, extra) => {
			const { code, stdout, stderr } = bootstrap(init(extra));
			expect(code, stderr).toBe(0);
			expect(stdout).toContain("unchanged since neon init");
			expect(readdirSync(cwd).sort()).toEqual([
				".env.example",
				".gitignore",
				"bin",
				"neon.ts",
				"node_modules",
				"package.json",
				"src",
			]);
			expect(
				JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")),
			).toMatchObject({
				name: "app",
				dependencies: { "@neon/config": "^9.0.0" },
			});
		});

		test("-y installs with the lockfile's package manager and does not repeat agent setup", () => {
			const vars = init();
			const { code, stdout, stderr } = bootstrap(
				vars,
				"-y",
				"--no-link",
				"--no-git",
			);
			expect(code, stderr).toBe(0);
			expect(stdout).toContain("installed with npm");
			expect(readdirSync(cwd)).toContain("package-lock.json");
		});

		test("works with init's own --context-file", () => {
			const vars = init();
			rmSync(cwd, { recursive: true });
			mkdirSync(cwd);
			const { code, stdout, stderr } = run(
				[
					"init",
					"-y",
					"--no-agent-setup",
					"--context-file",
					"neon.json",
					"--org-id",
					"org-a",
					"--project-id",
					"project-a",
					"--branch",
					"main",
				],
				vars,
			);
			expect(code, stderr).toBe(0);
			expect(stdout).toContain(`${NEXT} --context-file `);
			expect(readdirSync(cwd)).toContain("neon.json");
			expect(bootstrap(vars, "--context-file", "neon.json").code).toBe(0);
		});

		test("still works after init ran twice", () => {
			init();
			expect(bootstrap(init()).code).toBe(0);
		});

		test.each([
			["a file was added", "README.md"],
			["a file init wrote was changed", "neon.ts"],
		])("stops when %s", (_case, file) => {
			const vars = init();
			writeFileSync(join(cwd, file), "// mine\n");
			const before = readdirSync(cwd);
			const { code, stderr } = bootstrap(vars);
			expect(stderr).toContain(`or changed since: ${file}\n`);
			expect(stderr).toContain(
				"is not empty. Move the files listed above out of it",
			);
			expect(stderr).not.toContain("--force");
			expect(code).toBe(1);
			expect(readdirSync(cwd)).toEqual(before);
			expect(readFileSync(join(cwd, file), "utf8")).toBe("// mine\n");
		});

		test.each([
			["the app, in a directory that held a file before init", "app"],
			["another template", "hono"],
		])("does not offer --force for %s", (_case, template) => {
			if (template === "app") writeFileSync(join(cwd, "a.txt"), "");
			const { vars } = runInit();
			const { code, stderr } = run(
				["bootstrap", ".", "--template", template],
				vars,
			);
			expect(stderr).toContain(
				"is not empty. It already has a Neon setup. Choose an empty directory.",
			);
			expect(stderr).not.toContain("--force");
			expect(code).toBe(1);
		});

		test("stops without the flag", () => {
			const { NEON_EXPERIMENTAL: _flag, ...vars } = init();
			const { code, stderr } = bootstrap(vars);
			expect(stderr).toContain("Unknown template");
			expect(code).toBe(1);
		});

		test("leaves the directory alone when the neon.ts files conflict", () => {
			write(
				join(root, "templates/app/neon.ts"),
				`import { defineConfig } from "@neon/config/v1";
export default defineConfig({ ...process.env.X, auth: true });
`,
			);
			const vars = init();
			const before = readdirSync(cwd);
			const { code, stderr } = bootstrap(vars);
			expect(stderr).toContain("Nothing was written. Delete neon.ts");
			expect(code).toBe(1);
			expect(readdirSync(cwd)).toEqual(before);

			rmSync(join(cwd, "neon.ts"));
			expect(bootstrap(vars).code).toBe(0);
		});
	});
});

describe("neon verify with NEON_EXPERIMENTAL=1", { timeout: 60_000 }, () => {
	test("the manifest entry matches the module", async () => {
		vi.stubEnv("NEON_EXPERIMENTAL", "1");
		vi.resetModules();
		try {
			const { commandManifest } = await import("./manifest.js");
			const verify = await import("./verify.js");
			expect(commandManifest.at(-1)).toMatchObject({
				command: verify.command,
				describe: verify.describe,
			});
		} finally {
			vi.unstubAllEnvs();
			vi.resetModules();
		}
	});

	test("the help leaves out the name of the default", () => {
		const { stdout } = run(["verify", "--help"], FLAG);
		expect(stdout).toContain("--in-place");
		expect(stdout).not.toContain("--temporary-branch");
	});

	test.each([
		[
			["--migration", "--max-blocked", "5"],
			"--max-blocked needs a duration such as 500ms or 2s.",
		],
		[["--migrations"], "--migrations needs a directory."],
		[
			["--in-place", "--force", "--branch", ""],
			"--branch needs the name or ID of a branch.",
		],
		[["--migration", "--", "npm", "test"], "--migration runs no command."],
		[
			["--migration", "--", "npm", "test", "-h"],
			"--migration runs no command.",
		],
		[["--force"], "--force needs --in-place."],
		...[
			["--temporary-branch"],
			["--migration"],
			["--migrations", "sql"],
			["--accept-breaking", "0001"],
			["--database-name", "app"],
			["--role-name", "app"],
		].map((option): [string[], string] => [
			["--in-place", ...option],
			`it can't be used with ${option[0]}.`,
		]),
		[
			["--branch", "main", "--project-id", "p", "--", "no-such-tool"],
			"The command after -- is not on the PATH.",
		],
	])("rejects %j", (args, message) => {
		const { code, stderr } = run(["verify", ...args], {
			...FLAG,
			NEON_API_KEY: "test-key",
			NEON_API_HOST: "http://127.0.0.1:9",
		});
		expect(stderr).toContain(message);
		expect(code).toBe(1);
	});
});
