import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import which from "which";
import { log } from "../log.js";
import { commandEnv } from "../utils/package_manager.js";
import type { Check } from "./report.js";

const OWN_COMMAND =
	"To run the project's own checks instead, pass a command after --, such as `-- npm run check`.";

/**
 * Runs `command`, or the project's own `tsc` and `vitest` without one, with `neonEnv`. Their
 * output goes to stderr. `signal` stops the one that runs.
 */
export const runProjectChecks = async (
	cwd: string,
	neonEnv: Record<string, string>,
	command: readonly string[] | undefined,
	signal?: AbortSignal,
): Promise<Check[]> => {
	const options = { cwd, env: commandEnv(neonEnv), signal };
	if (command !== undefined) {
		const exit = await run(command, options);
		return [
			{
				name: commandName(command),
				...(exit === 0
					? { status: "ok" }
					: { status: "fail", reason: `exited with ${exit}` }),
			},
		];
	}
	return [
		existsSync(join(cwd, "tsconfig.json"))
			? await runTool(options, {
					name: "type check",
					packageName: "typescript",
					binary: "tsc",
					args: ["--noEmit"],
					// It can need types that another tool generates, such as `next typegen`.
					onFailure: `\n${OWN_COMMAND}`,
				})
			: {
					name: "type check",
					status: "inconclusive",
					reason: `There is no tsconfig.json in this directory.\n${OWN_COMMAND}`,
				},
		await runTool(options, {
			name: "tests",
			packageName: "vitest",
			binary: "vitest",
			args: ["run"],
			onFailure: "",
		}),
	];
};

/** The same checks when there is nothing to run them against. */
export const skippedProjectChecks = (
	command: readonly string[] | undefined,
	reason: string,
): Check[] =>
	(command === undefined
		? ["type check", "tests"]
		: [commandName(command)]
	).map((name) => ({ name, status: "inconclusive", reason }));

const commandName = (command: readonly string[]): string =>
	command.join(" ").replace(/\s+/g, " ");

/** Before a branch is created for it. The message leaves the name out, because telemetry sends it. */
export const assertCommandExists = ([
	executable = "",
]: readonly string[]): void => {
	if (which.sync(executable, { nothrow: true }) !== null) return;
	log.info("Not found: %s", executable);
	throw new Error(
		"The command after -- is not on the PATH. Run a tool of the project through its package manager, such as `-- npx vitest run`.",
	);
};

type RunOptions = {
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal: AbortSignal | undefined;
};

/** A test run that is asked to stop can still be cleaning up. */
const KILL_AFTER_MS = 5000;

const runTool = async (
	options: RunOptions,
	tool: {
		name: string;
		packageName: string;
		binary: string;
		args: string[];
		onFailure: string;
	},
): Promise<Check> => {
	const { name, packageName, binary, args, onFailure } = tool;
	const { signal } = options;
	const script = installedBinary(options.cwd, packageName, binary);
	if (script === undefined) {
		return {
			name,
			status: "inconclusive",
			reason: `${packageName} is not installed in this project.\n${OWN_COMMAND}`,
		};
	}
	signal?.throwIfAborted();
	// Not process.execPath, which is the CLI itself in the standalone binary.
	const exit = await run(["node", script, ...args], options);
	return exit === 0
		? { name, status: "ok" }
		: {
				name,
				status: "fail",
				reason: `\`${[binary, ...args].join(" ")}\` exited with ${exit}${onFailure}`,
			};
};

/** Run directly, because `npx --no tsc --noEmit` keeps `--noEmit` for itself and tsc writes files. */
const installedBinary = (
	cwd: string,
	packageName: string,
	binary: string,
): string | undefined => {
	let manifestPath: string;
	try {
		manifestPath = createRequire(join(cwd, "package.json")).resolve(
			`${packageName}/package.json`,
		);
	} catch {
		return undefined;
	}
	const { bin }: { bin?: Record<string, string> } = JSON.parse(
		readFileSync(manifestPath, "utf8"),
	);
	const path = bin?.[binary];
	return path === undefined ? undefined : join(dirname(manifestPath), path);
};

const run = (
	[executable = "", ...args]: readonly string[],
	{ cwd, env, signal }: RunOptions,
): Promise<number | NodeJS.Signals> =>
	new Promise((resolve, reject) => {
		// A test runner that is stopped can leave its workers behind, so they form a group. Such a
		// group can't read from the terminal.
		const detached = signal !== undefined && process.platform !== "win32";
		const child = spawn(executable, args, {
			cwd,
			env,
			detached,
			// npm and the other package managers are .cmd files on Windows, which need a shell.
			shell: process.platform === "win32" && executable !== "node",
			// stdout carries the report, which `--output json` consumers parse.
			stdio: [detached ? "ignore" : "inherit", 2, 2],
		});
		let killing: NodeJS.Timeout | undefined;
		const kill = (name: NodeJS.Signals) => {
			if (!detached || child.pid === undefined) return child.kill(name);
			try {
				process.kill(-child.pid, name);
			} catch {
				// Nothing of the group is left.
			}
		};
		const stop = () => {
			kill("SIGTERM");
			killing = setTimeout(() => kill("SIGKILL"), KILL_AFTER_MS);
		};
		signal?.addEventListener("abort", stop, { once: true });
		child.on("error", reject);
		child.on("close", (code, killedBy) => {
			clearTimeout(killing);
			signal?.removeEventListener("abort", stop);
			if (!signal?.aborted) return resolve(code ?? killedBy ?? 1);
			// Nothing of the project still runs when the caller goes on.
			kill("SIGKILL");
			reject(signal.reason);
		});
	});
