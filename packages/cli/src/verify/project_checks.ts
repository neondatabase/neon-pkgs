import { existsSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import which from "which";
import { log } from "../log.js";
import { commandEnv } from "../utils/package_manager.js";
import { findBun, hasBunTests } from "./bun.js";
import { installedBinary } from "./installed_binary.js";
import type { Check } from "./report.js";

const OWN_COMMAND =
	"To run the project's own checks instead, pass a command after --, such as `-- npm run check`.";

/**
 * Runs `command`, or the project's own `tsc` and tests without one, with `neonEnv`. Their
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
		runsBunTest(cwd)
			? await runBunTest(options)
			: await runTool(options, {
					name: "tests",
					packageName: "vitest",
					binary: "vitest",
					args: ["run"],
					onFailure: "",
				}),
	];
};

/** Vitest where it is installed. */
const runsBunTest = (cwd: string): boolean =>
	installedBinary(cwd, "vitest", "vitest") === undefined && hasBunTests(cwd);

/** Whether Bun can load dotenv files for the checks. A command such as `npm test` can start it. */
export const mayRunBun = (
	cwd: string,
	command: readonly string[] | undefined,
): boolean => command !== undefined || runsBunTest(cwd);

const runBunTest = async (options: RunOptions): Promise<Check> => {
	const bun = findBun(options.cwd);
	if (bun === undefined) {
		return {
			name: "tests",
			status: "inconclusive",
			reason: `bun is not on the PATH.\n${OWN_COMMAND}`,
		};
	}
	options.signal?.throwIfAborted();
	const exit = await run([bun, "test"], options);
	return exit === 0
		? { name: "tests", status: "ok" }
		: {
				name: "tests",
				status: "fail",
				reason: `\`bun test\` exited with ${exit}`,
			};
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
	// Not through npx: `npx --no tsc --noEmit` keeps `--noEmit` for itself, and tsc writes files.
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

const run = async (
	[executable = "", ...args]: readonly string[],
	{ cwd, env, signal }: RunOptions,
): Promise<number | string> => {
	// A test runner that is stopped can leave its workers behind, so they form a group. Such a
	// group can't read from the terminal.
	const detached = signal !== undefined && process.platform !== "win32";
	const child = execa(executable, args, {
		cwd,
		env,
		// `env` is complete, and leaves out the API key that this process can have.
		extendEnv: false,
		reject: false,
		detached,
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
	const result = await child;
	clearTimeout(killing);
	signal?.removeEventListener("abort", stop);
	if (signal?.aborted) {
		// Nothing of the project still runs when the caller goes on.
		kill("SIGKILL");
		throw signal.reason;
	}
	const exit = result.exitCode ?? result.signal;
	if (exit !== undefined) return exit;
	log.info("%s", result.originalMessage);
	throw new Error("Could not start the project's checks.");
};
