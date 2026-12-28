import { readdirSync } from "node:fs";
import { devNull } from "node:os";
import { basename, join } from "node:path";
import { execa } from "execa";
import semver from "semver";
import which from "which";
import {
	commandEnv,
	detectProjectPackageManager,
	pinnedPackageManager,
} from "../utils/package_manager.js";
import { installedBinary } from "./installed_binary.js";

export const findBun = (cwd: string): string | undefined =>
	installedBinary(cwd, "bun", "bun") ??
	which.sync("bun", { nothrow: true }) ??
	undefined;

const TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;

const isBunProject = (cwd: string): boolean =>
	(pinnedPackageManager(cwd) ?? detectProjectPackageManager(cwd)) === "bun";

/** Whether the project uses Bun, by its pin or lockfile, and has a file that `bun test` runs. */
export const hasBunTests = (cwd: string): boolean =>
	isBunProject(cwd) && hasTestFile(cwd);

const hasTestFile = (directory: string): boolean =>
	readdirSync(directory, { withFileTypes: true }).some((entry) =>
		entry.isDirectory()
			? entry.name !== "node_modules" &&
				!entry.name.startsWith(".") &&
				hasTestFile(join(directory, entry.name))
			: TEST_FILE.test(entry.name),
	);

/** Whether `command`, or the tests without one, is known to run with Bun. */
const usesBun = (
	cwd: string,
	command: readonly string[] | undefined,
): boolean => command === undefined || namesBun(command) || isBunProject(cwd);

const namesBun = ([executable = ""]: readonly string[]): boolean =>
	/^bun(?:\.exe)?$/i.test(basename(executable));

/** The first version that takes `--no-env-file` from BUN_OPTIONS. */
const NO_ENV_FILE_SINCE = "1.3.3";

/**
 * Keeps every Bun below the checks from loading dotenv files, in any directory and for any
 * NODE_ENV. A variable in one that nobody looked at could lead to another branch.
 */
export const WITHOUT_ENV_FILES = { BUN_OPTIONS: "--no-env-file" };

export type BunFiles = {
	/** The variables that only the files set, as a test would see them. Never a Neon API key. */
	added: Record<string, string>;
	/** Every variable of the files, with references resolved among them. */
	raw: Record<string, string>;
};

/**
 * What Bun would load from `.env`, `.env.test` and `.env.test.local` in `cwd` for a test that
 * runs with `neonEnv`. Bun is asked, because it reads more notations than `readEnvFile`
 * and resolves references. Empty when nothing says that the project uses Bun.
 */
export const readBunFiles = async (
	cwd: string,
	neonEnv: Record<string, string>,
	command: readonly string[] | undefined,
): Promise<BunFiles> => {
	const bun =
		command !== undefined && namesBun(command) ? command[0] : findBun(cwd);
	if (bun === undefined || !usesBun(cwd, command)) {
		return { added: {}, raw: {} };
	}
	const present = commandEnv(neonEnv);
	const bare = { PATH: process.env.PATH };
	const [seen, alone, launched] = await Promise.all([
		variablesOf(bun, cwd, { ...present, BUN_OPTIONS: "" }),
		variablesOf(bun, cwd, bare),
		// Not from a file: what a launcher script of Bun sets, such as NODE_PATH.
		variablesOf(bun, cwd, { ...bare, ...WITHOUT_ENV_FILES }),
	]);
	const names = Object.keys(alone).filter(
		(key) => alone[key] !== launched[key],
	);
	return {
		added: Object.fromEntries(
			names
				.filter(
					(key) =>
						present[key] === undefined &&
						key.toUpperCase() !== "NEON_API_KEY",
				)
				.map((key) => [key, seen[key]]),
		),
		raw: Object.fromEntries(names.map((key) => [key, alone[key]])),
	};
};

const variablesOf = async (
	bun: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<Record<string, string>> => {
	const { stdout } = await execa(
		bun,
		[
			// Without bunfig.toml, whose preloads are code of the project.
			`--config=${devNull}`,
			"-e",
			"process.stdout.write(JSON.stringify([Bun.version, process.env]))",
		],
		{
			cwd,
			env: { BUN_OPTIONS: "", ...env, NODE_ENV: "test" },
			extendEnv: false,
			reject: false,
			stdin: "ignore",
		},
	);
	const [version, { BUN_OPTIONS: _, ...variables }] = parseAnswer(stdout);
	if (semver.lt(version, NO_ENV_FILE_SINCE)) {
		throw new Error(
			`The checks need Bun ${NO_ENV_FILE_SINCE} or later. An older one loads .env files that can lead the tests to another branch.`,
		);
	}
	return variables;
};

const parseAnswer = (stdout: string): [string, Record<string, string>] => {
	try {
		return JSON.parse(stdout);
	} catch {
		// Without the cause, which quotes what Bun printed.
		throw new Error(
			"Could not ask Bun which variables it loads from the .env files, so nothing was run.",
		);
	}
};
