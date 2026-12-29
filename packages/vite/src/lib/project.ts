import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
	assertFunctionEnv,
	authoredFunctions,
	type Config,
	ConfigValidationError,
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
	/** The command that prepares a branch, from the options of the plugin. */
	setupCommand: string | undefined;
}

/** Finds the closest `neon.ts` at or above `root` and evaluates it with the dotenv files loaded. */
export async function loadProject(
	root: string,
	{ setupCommand }: Partial<Pick<Project, "setupCommand">> = {},
): Promise<Project> {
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
		setupCommand,
	};
}

export const readFile = (path: string): string | undefined =>
	existsSync(path) ? readFileSync(path, "utf8") : undefined;

/** Every variable of the linked branch that `neon.ts` implies. */
export const branchVariables = (project: Project): Variables =>
	readVariables(
		project,
		policyEnvKeys(
			resolveConfig(project.config, { name: "local", exists: false }),
		),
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
	{ dir, dotenv, link, setupCommand }: Project,
	keys: readonly string[],
): Variables {
	const source: Record<string, string | undefined> =
		Object.keys(dotenv).length > 0 ? dotenv : process.env;

	const missing = keys.filter((key) => !source[key]);
	if (missing.length > 0) {
		throw new Error(
			link.branch
				? `${missing.join(", ")} not set in ${dir}. ${
						setupCommand
							? `Run \`${setupCommand}\`.`
							: "Run `neon env pull`. If that does not set them, a service in neon.ts may not be deployed on this branch yet. Run the app's setup command if it has one, or `neon deploy`."
					}`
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
	if (overridden.length > 0) {
		throw new Error(
			`Your environment overrides ${overridden.join(", ")} with a value that is not the linked branch's. Unset it, or run \`neon env pull\` when the environment is right.`,
		);
	}
	return Object.fromEntries(keys.map((key) => [key, source[key] ?? ""]));
}

/** Fails when a variable that a served Function requires is unset. */
export function assertServedEnvironment(
	{ config, setupCommand }: Project,
	served: readonly ResolvedFunctionConfig[],
): void {
	const slugs = new Set(served.map(({ slug }) => slug));
	const functions = Object.entries(authoredFunctions(config) ?? {}).filter(
		([slug]) => slugs.has(slug),
	);
	try {
		assertFunctionEnv(
			{ functions: Object.fromEntries(functions) },
			"development",
		);
	} catch (error) {
		if (!setupCommand || !(error instanceof ConfigValidationError))
			throw error;
		throw new Error(
			`${error.message}\nIf you have not run \`${setupCommand}\` yet, run it first.`,
		);
	}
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
