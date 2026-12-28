import { readdirSync } from "node:fs";
import { devNull } from "node:os";
import { basename, join } from "node:path";
import { execa } from "execa";
import which from "which";
import { log } from "../log.js";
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

/** Whether the project uses Bun, by its pin or lockfile, and has a file that `bun test` runs. */
export const hasBunTests = (cwd: string): boolean =>
	(pinnedPackageManager(cwd) ?? detectProjectPackageManager(cwd)) === "bun" &&
	hasTestFile(cwd);

const hasTestFile = (directory: string): boolean =>
	readdirSync(directory, { withFileTypes: true }).some((entry) =>
		entry.isDirectory()
			? entry.name !== "node_modules" &&
				!entry.name.startsWith(".") &&
				hasTestFile(join(directory, entry.name))
			: TEST_FILE.test(entry.name),
	);

export type BunVariables = {
	/** What a test gets when Bun runs it, from the environment and from the files. */
	seen: Record<string, string>;
	/** Has to be set for the tests in any case. */
	needed: Record<string, string>;
};

/**
 * The variables of a test that Bun runs in `cwd` with `neonEnv`. Bun loads `.env`, `.env.test`
 * and `.env.test.local` by itself and resolves the references in them. What is set already wins,
 * also when it is empty. Bun itself is asked, so no difference between two readers of these
 * files can hide a variable.
 */
export const variablesUnderBun = async (
	cwd: string,
	neonEnv: Record<string, string>,
	command: readonly string[] | undefined,
): Promise<BunVariables> => {
	const bun = bunOf(command) ?? findBun(cwd);
	if (bun === undefined) {
		// Something like `npx bun test` can still bring one. It then loads no file.
		const options = [process.env.BUN_OPTIONS, "--no-env-file"];
		return {
			seen: {},
			needed: { BUN_OPTIONS: options.filter(Boolean).join(" ") },
		};
	}
	const { exitCode, stdout } = await execa(
		bun,
		[
			// Without bunfig.toml, whose preloads are code of the project.
			`--config=${devNull}`,
			"-e",
			"process.stdout.write(JSON.stringify(process.env))",
		],
		{
			cwd,
			env: { ...commandEnv(neonEnv), NODE_ENV: "test" },
			extendEnv: false,
			reject: false,
			stdin: "ignore",
		},
	);
	if (exitCode !== 0) {
		log.debug("bun -e exited with %s", exitCode);
		throw new Error(
			"Could not ask Bun which variables it loads from the .env files, so nothing was run.",
		);
	}
	const seen: Record<string, string> = JSON.parse(stdout);
	// The key of this process is not passed on, so one in a file would take its place.
	return { seen, needed: seen.NEON_API_KEY ? { NEON_API_KEY: "" } : {} };
};

/** The Bun that a command names, which need not be the one on the PATH. */
const bunOf = (command: readonly string[] = []): string | undefined => {
	const [executable = ""] = command;
	return /^bun(?:\.exe)?$/i.test(basename(executable))
		? executable
		: undefined;
};
