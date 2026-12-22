import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { commandEnv } from "../utils/package_manager.js";
import type { Check } from "./report.js";

/** Runs the project's own `tsc` and `vitest` with `neonEnv`. Their output goes to stderr. */
export const runProjectChecks = async (
	cwd: string,
	neonEnv: Record<string, string>,
): Promise<Check[]> => [
	existsSync(join(cwd, "tsconfig.json"))
		? await runTool(cwd, neonEnv, {
				name: "type check",
				packageName: "typescript",
				binary: "tsc",
				args: ["--noEmit"],
			})
		: {
				name: "type check",
				status: "inconclusive",
				reason: "There is no tsconfig.json in this directory.",
			},
	await runTool(cwd, neonEnv, {
		name: "tests",
		packageName: "vitest",
		binary: "vitest",
		args: ["run"],
	}),
];

const runTool = async (
	cwd: string,
	neonEnv: Record<string, string>,
	tool: { name: string; packageName: string; binary: string; args: string[] },
): Promise<Check> => {
	const { name, packageName, binary, args } = tool;
	const script = installedBinary(cwd, packageName, binary);
	if (script === undefined) {
		return {
			name,
			status: "inconclusive",
			reason: `${packageName} is not installed in this project.`,
		};
	}
	const exit = await runNode([script, ...args], cwd, commandEnv(neonEnv));
	return exit === 0
		? { name, status: "ok" }
		: { name, status: "fail", reason: `${binary} exited with ${exit}` };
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

const runNode = (
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<number | NodeJS.Signals> =>
	new Promise((resolve, reject) => {
		// Not process.execPath, which is the CLI itself in the standalone binary.
		const child = spawn("node", args, {
			cwd,
			env,
			// stdout carries the report, which `--output json` consumers parse.
			stdio: ["inherit", 2, 2],
		});
		child.on("error", reject);
		child.on("close", (code, signal) => resolve(code ?? signal ?? 1));
	});
