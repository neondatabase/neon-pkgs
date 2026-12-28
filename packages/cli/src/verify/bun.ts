import { readdirSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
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

const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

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

/**
 * The variables that a test gets when Bun runs it in `cwd` with `neonEnv`. Bun loads `.env`,
 * `.env.test` and `.env.test.local` by itself and resolves the references in them. What is set
 * already wins, also when it is empty. Bun itself is asked, so no difference between two readers
 * of these files can hide a variable. Empty without Bun.
 */
export const variablesUnderBun = async (
	cwd: string,
	neonEnv: Record<string, string>,
): Promise<Record<string, string>> => {
	const bun = findBun(cwd);
	if (bun === undefined) return {};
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
	return JSON.parse(stdout);
};
