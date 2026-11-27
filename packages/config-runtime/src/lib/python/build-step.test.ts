import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runBuildStep, shellCommand } from "./build-step.js";
import {
	failure,
	findTestUv,
	offlineUvEnv,
	UV_SKIP_REASON,
	writeTree,
	writeWheel,
} from "./test-utils.js";

const uv = findTestUv();

let root: string;
let project: string;
let staged: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-build-step-"));
	project = join(root, "dev/api");
	staged = join(root, "staged");
	mkdirSync(staged, { recursive: true });
	const wheels = join(root, "wheels");
	// A dependency the build can import, from a wheel made here.
	writeWheel(wheels, {
		name: "purelib",
		version: "1.0",
		files: { "purelib/__init__.py": "VALUE = 'from purelib'\n" },
	});
	env = offlineUvEnv(wheels, join(root, "uv-cache"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** The developer's project, locked, and a staged copy of it with `files` added. */
const setUp = (files: Record<string, string> = {}, deps: string[] = []) => {
	writeTree(project, {
		"pyproject.toml": `[project]\nname = "api"\nversion = "0.1.0"\nrequires-python = ">=3.14"\ndependencies = [${deps.map((d) => `"${d}"`).join(", ")}]\n`,
	});
	const locked = spawnSync(uv ?? "uv", ["lock"], {
		cwd: project,
		env,
		encoding: "utf8",
	});
	expect(locked.status).toBe(0);
	writeTree(staged, {
		"pyproject.toml": readFileSync(join(project, "pyproject.toml"), "utf8"),
		...files,
	});
};

const run = (build?: string, extraEnv: NodeJS.ProcessEnv = {}) =>
	runBuildStep({
		slug: "api",
		uv: uv ?? "uv",
		staged,
		project,
		build,
		env: { ...env, ...extraEnv },
	});

/** A stand-in for a Django project's manage.py: what collectstatic would do, nothing more. */
const managePy = (onCollectstatic: string) =>
	`#!/usr/bin/env python
# A Django project's command-line utility.
import pathlib, sys
if sys.argv[1:] == ["collectstatic", "--noinput"]:
${onCollectstatic
	.split("\n")
	.map((line) => `    ${line}`)
	.join("\n")}
`;

describe.skipIf(uv === undefined)(
	`runBuildStep ${uv ? "" : UV_SKIP_REASON}`,
	() => {
		test("does nothing without a build command", async () => {
			setUp({
				"manage.py": managePy(
					'pathlib.Path("collected").write_text("1")',
				),
			});
			await expect(run()).resolves.toEqual({ ran: false, warnings: [] });
			// No Django detection: a manage.py alone runs nothing.
			expect(existsSync(join(staged, "collected"))).toBe(false);
		}, 120_000);

		test("runs Django's collectstatic when neon.ts names it, and its output ships", async () => {
			setUp({
				"manage.py": managePy(
					'out = pathlib.Path("staticfiles")\nout.mkdir()\n(out / "app.css").write_text("body{}")',
				),
			});
			await expect(
				run("python manage.py collectstatic --noinput"),
			).resolves.toEqual({ ran: true, warnings: [] });
			expect(
				readFileSync(join(staged, "staticfiles/app.css"), "utf8"),
			).toBe("body{}");
		}, 120_000);

		test("runs the build command in the copy, in the project's environment, with its env", async () => {
			setUp({ "gen.py": "" }, ["purelib"]);
			const result = await run(
				"python -c \"import os, purelib, pathlib; pathlib.Path('generated').mkdir(); pathlib.Path('generated/out.txt').write_text(purelib.VALUE + ' ' + os.environ['GREETING'])\"",
				{ GREETING: "hello" },
			);
			expect(result).toEqual({ ran: true, warnings: [] });
			expect(
				readFileSync(join(staged, "generated/out.txt"), "utf8"),
			).toBe("from purelib hello");
			// The environment lives in a scratch directory, not the developer's project.
			expect(readdirSync(project).sort()).toEqual([
				"pyproject.toml",
				"uv.lock",
			]);
			expect(existsSync(join(staged, ".venv"))).toBe(false);
		}, 120_000);

		test("warns when the build command leaves the copy unchanged", async () => {
			setUp();
			const elsewhere = join(root, "elsewhere.txt");
			const result = await run(`echo out > ${elsewhere}`);
			expect(result.warnings).toEqual([
				expect.stringContaining(
					`the build command \`echo out > ${elsewhere}\` didn't change anything in the function's directory`,
				),
			]);
		}, 120_000);

		test("fails when the build writes into .neon/", async () => {
			setUp();
			const message = await failure(
				run("mkdir .neon && echo x > .neon/function.json"),
			);
			expect(message).toContain("the build wrote into .neon/");
		}, 120_000);

		test("fails with the command's output when it fails", async () => {
			setUp();
			const message = await failure(
				run("echo compiling; echo broken >&2; exit 3"),
			);
			expect(message).toContain(
				"the build command `echo compiling; echo broken >&2; exit 3` failed (exit code 3)",
			);
			expect(message).toContain("broken");
			expect(message).toContain("compiling");
		}, 120_000);

		test("holds the environment to uv.lock", async () => {
			setUp();
			writeTree(project, {
				"pyproject.toml":
					'[project]\nname = "api"\nversion = "0.1.0"\nrequires-python = ">=3.14"\ndependencies = ["purelib"]\n',
			});
			const message = await failure(run("true"));
			expect(message).toContain("`--locked` was provided");
		}, 120_000);
	},
);

describe("shellCommand", () => {
	test("is sh -c on macOS and Linux", async () => {
		await expect(
			shellCommand("npm run build", root, "linux", {}),
		).resolves.toEqual(["sh", "-c", "npm run build"]);
	});

	test("runs a .cmd file through cmd.exe on Windows, so the command keeps its quotes", async () => {
		const build = "python -c \"print('built')\" && npm run build";
		const argv = await shellCommand(build, root, "win32", {
			ComSpec: "C:\\Windows\\system32\\cmd.exe",
		});
		expect(argv).toEqual([
			"C:\\Windows\\system32\\cmd.exe",
			"/d",
			"/c",
			join(root, "build.cmd"),
		]);
		expect(readFileSync(join(root, "build.cmd"), "utf8")).toBe(
			`@echo off\r\n${build}\r\n`,
		);
		await expect(shellCommand(build, root, "win32", {})).resolves.toEqual([
			"cmd.exe",
			"/d",
			"/c",
			join(root, "build.cmd"),
		]);
	});
});
