import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
	assertFunctionEnv,
	authoredFunctions,
	type Config,
	loadConfigFromFile,
	type ResolvedFunctionConfig,
	resolveConfig,
} from "@neon/config";
import { NEON_ENV_VAR_KEYS, policyEnvKeys } from "@neon-internals/env-core/env";
import { withoutOriginsFunction } from "@neon-internals/env-core/realtime-origins";

/** The Function that serves the built frontend. Vite serves the frontend in development. */
export const FRONTEND_FUNCTION = "web";

/** Without it, another host serves the pages and forwards `/api/*` to `api`. */
export const hasFrontend = ({ functions }: Project): boolean =>
	functions.some(({ slug }) => slug === FRONTEND_FUNCTION);

type Variables = Record<string, string>;

export interface Project {
	/** The directory of `neon.ts`, `.neon` and the dotenv files. */
	dir: string;
	configPath: string;
	config: Config;
	functions: ResolvedFunctionConfig[];
	/** What `.env` and `.env.local` set. */
	dotenv: Variables;
	/** The content of every file that this was read from, by path. */
	files: Record<string, string | undefined>;
	/** The project and branch in `.neon`. */
	link: { branch?: string };
}

/** Finds the closest `neon.ts` at or above `root` and evaluates it with the dotenv files loaded. */
export async function loadProject(root: string): Promise<Project> {
	const dir = findProjectDir(root);
	const dotenv = readDotenv(dir);
	const loaded = await withEnvironment(dotenv, () =>
		loadConfigFromFile({ cwd: root }),
	);
	const { resolvedPath } = loaded;
	const config = withoutOriginsFunction(loaded.config);
	const { preview } = resolveConfig(config, { name: "local", exists: false });
	return {
		dir,
		configPath: resolvedPath,
		config,
		functions: (preview?.functions ?? []).map((fn) => ({
			...fn,
			source: resolve(dir, fn.source),
		})),
		dotenv,
		files: Object.fromEntries(
			[resolvedPath, join(dir, ".neon"), ...dotenvFiles(dir)].map(
				(path) => [path, readFile(path)],
			),
		),
		link: readLink(dir),
	};
}

export const readFile = (path: string): string | undefined =>
	existsSync(path) ? readFileSync(path, "utf8") : undefined;

/** Every variable of the linked branch that `neon.ts` implies. */
export const branchVariables = (project: Project): Variables =>
	readVariables(project, branchKeys(project));

const branchKeys = ({ config }: Project): string[] =>
	policyEnvKeys(resolveConfig(config, { name: "local", exists: false }));

/**
 * Fails when tests would run on two branches: some of the variables in `used`, which the tests
 * get, are from the dotenv files, and the environment replaces others. `neon verify` sets every
 * variable of a temporary branch, so none is from the files then.
 */
export function assertTestEnvironment(
	project: Project,
	used: NodeJS.Dict<string>,
): void {
	const { dotenv } = project;
	const { id } = NEON_ENV_VAR_KEYS.branch;
	const keys = branchKeys(project).filter((key) => dotenv[key]);
	const isFromFiles = (key: string) =>
		used[key] === dotenv[key] && process.env[key] !== dotenv[key];
	// A value that only the tests have is on purpose, from `.env.test.local` or `vite.config.ts`.
	const overridden = keys.filter(
		(key) =>
			used[key] &&
			used[key] !== dotenv[key] &&
			used[key] === process.env[key],
	);
	const isLinkedBranch = used[id] !== undefined && used[id] === dotenv[id];
	if (overridden.length > 0 && (isLinkedBranch || keys.some(isFromFiles)))
		throw overrideError(
			overridden,
			" To test on another database, unset the variable and set it only for the tests, in test.env or in a .env.test.local that they load.",
		);
}

const overrideError = (keys: string[], hint = "") =>
	new Error(
		`Your environment overrides ${keys.join(", ")} with a value that is not the linked branch's. Unset it, or run \`neon env pull\` when the environment is right.${hint}`,
	);

/** The variables that the URLs of the linked branch are made of. */
export const branchIdentity = (project: Project): Variables =>
	readVariables(project, [
		NEON_ENV_VAR_KEYS.branch.id,
		NEON_ENV_VAR_KEYS.branch.functionHostSuffix,
	]);

/**
 * Reads `keys` from the dotenv files, or from the environment when there are none. Fails when
 * one is missing, belongs to a branch other than the linked one, or is overridden by a
 * different value in the environment.
 */
function readVariables(
	{ dir, dotenv, link }: Project,
	keys: readonly string[],
): Variables {
	const source: Record<string, string | undefined> =
		Object.keys(dotenv).length > 0 ? dotenv : process.env;

	const missing = keys.filter((key) => !source[key]);
	if (missing.length > 0) {
		throw new Error(
			link.branch
				? `${missing.join(", ")} not set in ${dir}. Run \`neon env pull\`.`
				: `No Neon branch is linked in ${dir}. Run \`neon link\`.`,
		);
	}
	const { NEON_BRANCH: name, NEON_BRANCH_ID: id } = source;
	if (link.branch && link.branch !== name && link.branch !== id) {
		throw new Error(
			`The Neon variables in ${dir} belong to branch ${name || id}, and the linked branch is ${link.branch}. Run \`neon env pull\`.`,
		);
	}
	const overridden = keys.filter(
		(key) => process.env[key] && process.env[key] !== source[key],
	);
	if (overridden.length > 0) throw overrideError(overridden);
	return Object.fromEntries(keys.map((key) => [key, source[key] ?? ""]));
}

/** Fails when a variable that a served Function requires is unset. */
export function assertServedEnvironment(
	config: Config,
	served: readonly ResolvedFunctionConfig[],
): void {
	const slugs = new Set(served.map(({ slug }) => slug));
	const functions = Object.entries(authoredFunctions(config) ?? {}).filter(
		([slug]) => slugs.has(slug),
	);
	assertFunctionEnv(
		{ functions: Object.fromEntries(functions) },
		"development",
	);
}

let evaluating: Promise<unknown> = Promise.resolve();

/**
 * `neon.ts` reads `process.env` while it is evaluated. A variable set by the shell wins. One
 * call at a time, because the variables are removed again afterwards.
 */
function withEnvironment<T>(
	variables: Variables,
	run: () => Promise<T>,
): Promise<T> {
	const evaluate = async () => {
		const added = Object.entries({
			...variables,
			// The dev server replaces this with its own origin, which is not known yet.
			APP_ORIGIN: variables.APP_ORIGIN ?? "http://localhost",
		}).filter(([key]) => process.env[key] === undefined);
		for (const [key, value] of added) process.env[key] = value;
		try {
			return await run();
		} finally {
			for (const [key] of added) delete process.env[key];
		}
	};
	const result = evaluating.then(evaluate, evaluate);
	evaluating = result;
	return result;
}

const CONFIG_FILES = ["neon.ts", "neon.mts", "neon.js", "neon.mjs"];

function findProjectDir(root: string): string {
	for (let dir = root; ; dir = dirname(dir)) {
		if (CONFIG_FILES.some((name) => existsSync(join(dir, name))))
			return dir;
		// `loadConfigFromFile` stops at the same place.
		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) {
			throw new Error(
				`There is no neon.ts in ${root} or a directory above it. Create one, or run \`neon init\`.`,
			);
		}
	}
}

const dotenvFiles = (dir: string) =>
	[".env", ".env.local"].map((name) => join(dir, name));

function readDotenv(dir: string): Variables {
	const variables: Variables = {};
	for (const path of dotenvFiles(dir)) {
		Object.assign(variables, parseEnv(readFile(path) ?? ""));
	}
	return variables;
}

function readLink(dir: string): Project["link"] {
	const content = readFile(join(dir, ".neon"));
	if (content === undefined) return {};
	const link: unknown = JSON.parse(content);
	if (typeof link !== "object" || link === null) return {};
	const read = (key: string) => {
		const value: unknown = Reflect.get(link, key);
		return typeof value === "string" ? value : undefined;
	};
	return { branch: read("branch") ?? read("branchId") };
}
