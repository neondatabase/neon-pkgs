import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import { runCommand } from "./run-command.js";

export type BuildStepOptions = {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The CLI's pinned uv. */
	uv: string;
	/** The staged copy of the function's directory. The command runs here, never in `project`. */
	staged: string;
	/**
	 * The function's project directory in the developer's tree. Its pyproject.toml and
	 * uv.lock define the environment the command runs in; nothing is written there.
	 */
	project: string;
	/** The Python 3.14 the build runs on: the CLI's own. */
	python?: string | undefined;
	/** The function's `build` command from neon.ts, run with `sh -c` (cmd.exe on Windows). */
	build?: string | undefined;
	/** The command's environment: the function's environment from neon.ts over the CLI's. */
	env: NodeJS.ProcessEnv;
	/** The command's output as it arrives. */
	onOutput?: ((chunk: string) => void) | undefined;
};

export type BuildStepResult = {
	/** Whether a `build` command ran. */
	ran: boolean;
	/** Things the developer should look at. */
	warnings: string[];
};

/**
 * Run a Python function's `build` command from neon.ts in its staged copy. Whatever it
 * writes into the copy ships, ignored by git or not, which is why it runs on a copy: build
 * output such as Django's `staticfiles/` or a frontend's `dist/` is usually gitignored.
 * Nothing runs that neon.ts doesn't name: a Django project's `collectstatic` is its `build`
 * command, written in when the function is added.
 *
 * The command runs in a shell (`sh -c`, or cmd.exe on Windows) through `uv run` in the
 * project's environment, as `uv run` would run it locally, but that environment is created in a scratch directory
 * (`UV_PROJECT_ENVIRONMENT`) rather than the project's `.venv`, and `--locked` holds it to
 * uv.lock.
 *
 * Writing into `.neon/` fails, because the bundle's own files go there. A command that
 * leaves the copy unchanged gets a warning: it probably wrote somewhere else, such as an
 * absolute path, which has no effect on the bundle.
 */
export async function runBuildStep(
	options: BuildStepOptions,
): Promise<BuildStepResult> {
	const build = options.build;
	if (build === undefined || build.trim() === "") {
		return { ran: false, warnings: [] };
	}
	const scratch = await mkdtemp(join(tmpdir(), "neon-python-build-"));
	const env: NodeJS.ProcessEnv = {
		...options.env,
		UV_PROJECT_ENVIRONMENT: join(scratch, "venv"),
		// Imports during the build would leave __pycache__ in the copy, compiled by the build's
		// interpreter with staging paths. The bundle's bytecode is compiled afterwards.
		PYTHONDONTWRITEBYTECODE: "1",
	};
	// An activated virtualenv isn't the one uv is told to use, and it would only warn.
	delete env.VIRTUAL_ENV;
	const warnings: string[] = [];
	try {
		const before = await snapshot(options.staged);
		const run = await uvRun(
			options,
			env,
			await shellCommand(build, scratch, process.platform, env),
		);
		if (run.code !== 0) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				[
					`Function "${options.slug}": the build command \`${build}\` failed (exit code ${run.code}).`,
					`${run.stderr}\n${run.stdout}`.trim(),
				].join("\n"),
			);
		}
		if (sameSnapshot(before, await snapshot(options.staged))) {
			warnings.push(
				`Function "${options.slug}": the build command \`${build}\` didn't change anything in the function's directory. Only what it writes there, with relative paths, ships with the function.`,
			);
		}
		if (
			(await lstat(join(options.staged, ".neon")).catch(() => null)) !==
			null
		) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				`Function "${options.slug}": the build wrote into .neon/, which holds the bundle's own files. Write build output somewhere else in the function's directory.`,
			);
		}
		return { ran: true, warnings };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/**
 * The command line that runs `build` in a shell: `sh -c` on macOS and Linux. On Windows it
 * runs from a `.cmd` file in `scratch`, through cmd.exe, because cmd.exe doesn't parse the
 * quoting other programs use to pass it arguments.
 */
export async function shellCommand(
	build: string,
	scratch: string,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): Promise<string[]> {
	if (platform !== "win32") return ["sh", "-c", build];
	const script = join(scratch, "build.cmd");
	await writeFile(script, `@echo off\r\n${build}\r\n`);
	return [env.ComSpec ?? "cmd.exe", "/d", "/c", script];
}

async function uvRun(
	options: BuildStepOptions,
	env: NodeJS.ProcessEnv,
	command: string[],
) {
	try {
		return await runCommand(
			options.uv,
			[
				"run",
				"--project",
				options.project,
				// The CLI's Python 3.14, which the bundle is built for, not whichever one
				// requires-python lets uv pick or download.
				...(options.python ? ["--python", options.python] : []),
				"--locked",
				"--",
				...command,
			],
			{ cwd: options.staged, env, onOutput: options.onOutput },
		);
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InternalError,
			`Couldn't run uv at ${options.uv}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
}

/** Every entry under `dir`, with what's needed to tell whether it changed. */
async function snapshot(dir: string): Promise<Map<string, string>> {
	const entries = new Map<string, string>();
	const walk = async (current: string, prefix: string) => {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			const stats = await lstat(path);
			entries.set(key, `${stats.mode}:${stats.size}:${stats.mtimeMs}`);
			if (entry.isDirectory()) await walk(path, key);
		}
	};
	await walk(dir, "");
	return entries;
}

function sameSnapshot(a: Map<string, string>, b: Map<string, string>): boolean {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) {
		if (b.get(key) !== value) return false;
	}
	return true;
}
