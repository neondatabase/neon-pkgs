import { existsSync } from "node:fs";
import { join } from "node:path";
import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import { readEnvFile } from "../env_file.js";

/** The compute or branch in the host of a Neon connection string, Function or other service. */
const HOST_ID =
	/\b(?:ep|br)-[a-z]+-[a-z]+-[a-z0-9]+(?=(?:-[a-z0-9]+)?\.[a-z0-9.-]+\.neon\.(?:tech|build)\b)/g;

/** Not secret, and short or shared enough to be part of a value that is about something else. */
const DESCRIPTIVE = new Set<string>([
	...Object.values(NEON_ENV_VAR_KEYS.branch),
	NEON_ENV_VAR_KEYS.storage.region,
]);

/** `vars` with the database, role and password of `connection` in the connection strings. */
export const withConnection = (
	vars: Record<string, string>,
	{ pathname, username, password }: URL,
): Record<string, string> => {
	const changed = { ...vars };
	for (const key of Object.values(NEON_ENV_VAR_KEYS.postgres)) {
		const value = vars[key];
		if (value === undefined) continue;
		const url = new URL(value);
		changed[key] = Object.assign(url, {
			pathname,
			username,
			password,
		}).href;
	}
	return changed;
};

/** Of a Neon connection string only: a local one can be as short as "test". */
const passwordIn = (value: string): string[] =>
	value.search(HOST_ID) !== -1 && URL.canParse(value)
		? [decodeURIComponent(new URL(value).password)].filter(Boolean)
		: [];

/**
 * `vars` of a temporary branch, and an empty value for each of the project's variables that
 * reaches another branch: the `stale` ones, which Neon sets, and any other that names another
 * compute or branch, or repeats one of `credentials` or a credential that `vars` replaces.
 * Empty instead of unset, because a test setup that loads the dotenv files again only fills in
 * what is unset.
 */
export const isolatedVars = (
	project: NodeJS.Dict<string>,
	vars: Record<string, string>,
	other: {
		stale: readonly string[];
		credentials: readonly string[];
		/** Dotenv files, for a credential in them that `project` has another value of. */
		files?: readonly NodeJS.Dict<string>[];
	},
): { vars: Record<string, string>; emptied: string[] } => {
	const own = Object.values(vars).join("\n");
	const credentials = [...Object.keys(vars), ...other.stale]
		.filter((key) => !DESCRIPTIVE.has(key))
		.flatMap((key) =>
			[project, ...(other.files ?? [])].flatMap((source) =>
				source[key] !== vars[key] ? source[key] || [] : [],
			),
		)
		.flatMap((value) => [value, ...passwordIn(value)])
		.concat(other.credentials)
		.filter(Boolean);
	const reachesAnotherBranch = (value: string) =>
		credentials.some((credential) => value.includes(credential)) ||
		(value.match(HOST_ID) ?? []).some((id) => !own.includes(id));
	const emptied = Object.entries(project).flatMap(([key, value]) =>
		vars[key] === undefined &&
		value &&
		(other.stale.includes(key) || reachesAnotherBranch(value))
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
