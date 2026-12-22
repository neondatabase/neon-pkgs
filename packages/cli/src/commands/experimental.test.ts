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
		[CLI, ...args, "--no-analytics"],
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

	test("refuses a template that links outside its directory", () => {
		symlinkSync("../../work", join(root, "templates/app/outside"));
		const { code, stderr } = run(
			["bootstrap", "my-app", "--template", "app"],
			FLAG,
		);
		expect(stderr).toContain(
			"ERROR: The template links to a file outside its directory.\n",
		);
		expect(code).toBe(1);
		expect(readdirSync(cwd)).toEqual([]);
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
});

describe("neon init with NEON_EXPERIMENTAL=1", { timeout: 60_000 }, () => {
	const NEXT = "neon bootstrap my-app --template app";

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

	test("-y prints the bootstrap command only for an empty directory", () => {
		const args = [
			"init",
			"-y",
			"--no-link",
			"--no-config",
			"--no-agent-setup",
		];
		expect(run(args, FLAG).stdout).toContain(NEXT);
		expect(run(args).stdout).not.toContain(NEXT);
		writeFileSync(join(cwd, "README.md"), "mine\n");
		expect(run(args, FLAG).stdout).not.toContain(NEXT);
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

	test.each([
		[
			["--migration", "--max-blocked", "5"],
			"--max-blocked needs a duration such as 500ms or 2s.",
		],
		[["--migrations", "sql"], "--migrations needs --migration."],
		[["--migration", "--migrations"], "--migrations needs a directory."],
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
