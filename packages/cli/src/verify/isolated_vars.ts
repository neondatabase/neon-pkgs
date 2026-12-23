import { existsSync } from "node:fs";
import { join } from "node:path";
import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { readEnvFile } from "../env_file.js";

/** The host of a Neon compute, which every connection string of a branch names. */
const COMPUTE = /\bep-[a-z]+-[a-z]+-[a-z0-9]+/g;

/** Not secret, and short or shared enough to be part of a value that is about something else. */
const DESCRIPTIVE = new Set<string>([
	...Object.values(NEON_ENV_VAR_KEYS.branch),
	NEON_ENV_VAR_KEYS.storage.region,
]);

/**
 * `vars` of a temporary branch, and an empty value for each of the project's variables that
 * reaches another branch: the `stale` ones, which Neon sets, and any other that names another
 * compute or repeats a credential that `vars` replaces. Empty instead of unset, because a test
 * setup that loads the dotenv files again only fills in what is unset.
 */
export const isolatedVars = (
	project: NodeJS.Dict<string>,
	vars: Record<string, string>,
	stale: readonly string[],
): { vars: Record<string, string>; emptied: string[] } => {
	const own = Object.values(vars).join("\n");
	const replaced = [...Object.keys(vars), ...stale]
		.filter((key) => !DESCRIPTIVE.has(key) && project[key] !== vars[key])
		.flatMap((key) => project[key] || []);
	const reachesAnotherBranch = (value: string) =>
		replaced.some((credential) => value.includes(credential)) ||
		(value.match(COMPUTE) ?? []).some((compute) => !own.includes(compute));
	const emptied = Object.entries(project).flatMap(([key, value]) =>
		vars[key] === undefined &&
		value &&
		(stale.includes(key) || reachesAnotherBranch(value))
			? [key]
			: [],
	);
	return {
		vars: {
			...Object.fromEntries(emptied.map((key) => [key, ""])),
			...vars,
		},
		emptied,
	};
};

/** What a test setup such as Vite's `loadEnv` adds to `.env` and `.env.local`. */
export const readTestEnvFiles = (cwd: string): Record<string, string> =>
	Object.assign(
		{},
		...[".env.test", ".env.test.local"]
			.map((name) => join(cwd, name))
			.filter((path) => existsSync(path))
			.map(readEnvFile),
	);
