import { type Dirent, readdirSync } from "node:fs";
import { devNull } from "node:os";
import { basename, join } from "node:path";
import { execa } from "execa";
import coerce from "semver/functions/coerce.js";
import lt from "semver/functions/lt.js";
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

const hasTestFile = (directory: string): boolean => {
	let entries: Dirent[];
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return false; // Bun can't read it either. The error would name the path in telemetry.
	}
	return entries.some((entry) =>
		entry.isDirectory()
			? entry.name !== "node_modules" &&
				!entry.name.startsWith(".") &&
				hasTestFile(join(directory, entry.name))
			: TEST_FILE.test(entry.name),
	);
};

/** The Bun that runs `command`, or the tests without one, where something says that Bun does. */
const bunFor = (
	cwd: string,
	command: readonly string[] | undefined,
): string | undefined => {
	const [executable = ""] = command ?? [];
	if (/^bun(?:\.exe)?$/i.test(basename(executable))) return executable;
	return command === undefined || isBunProject(cwd)
		? findBun(cwd)
		: undefined;
};

/** The first version that takes `--no-env-file` from BUN_OPTIONS. */
const NO_ENV_FILE_SINCE = "1.3.3";

/** Before a branch is created for the checks. */
export const assertBunVersion = async (
	cwd: string,
	command: readonly string[] | undefined,
): Promise<void> => {
	const bun = bunFor(cwd, command);
	if (bun === undefined) return;
	const { stdout } = await execa(bun, ["--version"], {
		cwd,
		reject: false,
	});
	const version = coerce(stdout)?.version;
	if (version === undefined) throw new Error(NO_ANSWER);
	if (lt(version, NO_ENV_FILE_SINCE)) {
		throw new Error(
			`This project's Bun is ${version}, and the checks need ${NO_ENV_FILE_SINCE} or later. An older one loads .env files that can lead the tests to another branch. Run \`bun upgrade\`, or update the \`bun\` package if the project installs it.`,
		);
	}
};

const NO_ANSWER =
	"Could not run Bun for the checks. Check that `bun --version` works in this directory.";

/**
 * Keeps every Bun below the checks from loading dotenv files, in any directory and for any
 * NODE_ENV. A variable in one that nobody looked at could lead to another branch. `options` are
 * the BUN_OPTIONS of the shell. They go last, because a `--` in them ends the options, and not
 * at all with an `--env-file`, which Bun prefers.
 */
export const withoutEnvFiles = (options = ""): { BUN_OPTIONS: string } => ({
	BUN_OPTIONS: options.includes("--env-file")
		? "--no-env-file"
		: `--no-env-file ${options}`.trim(),
});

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
	const bun = bunFor(cwd, command);
	if (bun === undefined) return { added: {}, raw: {} };
	const present = commandEnv(neonEnv);
	const bare = { PATH: process.env.PATH };
	const [seen, alone, launched] = await Promise.all([
		variablesOf(bun, cwd, { ...present, BUN_OPTIONS: "" }),
		variablesOf(bun, cwd, bare),
		// Not from a file: what a launcher script of Bun sets, such as NODE_PATH.
		variablesOf(bun, cwd, { ...bare, ...withoutEnvFiles() }),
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
			"process.stdout.write(JSON.stringify(process.env))",
		],
		{
			cwd,
			env: { BUN_OPTIONS: "", ...env, NODE_ENV: "test" },
			extendEnv: false,
			reject: false,
			stdin: "ignore",
		},
	);
	try {
		const { BUN_OPTIONS: _, ...variables } = JSON.parse(stdout);
		return variables;
	} catch {
		// Without the cause, which quotes what Bun printed.
		throw new Error(NO_ANSWER);
	}
};
