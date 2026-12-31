import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
	assertFunctionEnv,
	authoredFunctions,
	type Config,
	ConfigValidationError,
	loadConfigFromFile,
	missingFunctionEnv,
	type ResolvedFunctionConfig,
	resolveConfig,
} from "@neon/config";
import { NEON_ENV_VAR_KEYS, policyEnvKeys } from "@neon-internals/env-core/env";
import { withoutOriginsFunction } from "@neon-internals/env-core/realtime-origins";
import {
	expandDotenv,
	removeCopies,
	restoreCopies,
	shellEnvironment,
} from "./dotenv-copies.js";

/** The Function that serves the built frontend. Vite serves the frontend in development. */
export const FRONTEND_FUNCTION = "web";

/** Without it, another host serves the pages and forwards `/api/*` to `api`. */
export const hasFrontend = ({ functions }: Project): boolean =>
	functions.some(({ slug }) => slug === FRONTEND_FUNCTION);

type Variables = Record<string, string>;

/**
 * `process` in the environment means that the environment holds every variable, whatever the
 * dotenv files and `.neon` say.
 */
const ENV_SOURCE = "NEON_ENV_SOURCE";
const USE_ENVIRONMENT = `To use only the environment, set ${ENV_SOURCE}=process.`;

export interface Project {
	/** The directory of `neon.ts`, `.neon` and the dotenv files. */
	dir: string;
	configPath: string;
	config: Config;
	functions: ResolvedFunctionConfig[];
	/** Whether `NEON_ENV_SOURCE` is `process`. `dotenv` and `link` are empty then. */
	usesProcessEnv: boolean;
	/** What `.env` and `.env.local` set. */
	dotenv: Variables;
	/** The content of every file that this was read from, by path. */
	files: Files;
	/** The project and branch in `.neon`. */
	link: { branch?: string; projectId?: string };
	/** The ID of the branch that the variables are for. */
	branchId: string | undefined;
	/** The command that prepares a branch, from the options of the plugin. */
	setupCommand: string | undefined;
}

/** Finds the closest `neon.ts` at or above `root` and evaluates it with its variables loaded. */
export async function loadProject(
	root: string,
	{
		keepsCopies = false,
		setupCommand,
	}: Partial<Pick<Project, "setupCommand">> & {
		/** Leaves what Start copied in the environment, for another app in this process. */
		keepsCopies?: boolean;
	} = {},
): Promise<Project> {
	const dir = findProjectDir(root);
	const usesProcessEnv = isEnvironmentComplete();
	// Read once, before anything uses them, so `files` tells when one has changed since.
	const contents = readFiles([
		...CONFIG_FILES.map((name) => join(dir, name)),
		linkFile(dir),
		...dotenvFiles(dir),
	]);
	const inFiles = parseDotenv(dir, contents);
	const dotenv = usesProcessEnv ? {} : inFiles;
	const loaded = await withEnvironment(dotenv, keepsCopies, () =>
		loadConfigFromFile({ cwd: root }),
	);
	const { resolvedPath } = loaded;
	const config = withoutOriginsFunction(loaded.config);
	const { preview } = resolveConfig(config, { name: "local", exists: false });
	const variables =
		Object.keys(dotenv).length > 0 ? dotenv : shellEnvironment();
	return {
		dir,
		branchId: variables[NEON_ENV_VAR_KEYS.branch.id],
		configPath: resolvedPath,
		config,
		functions: (preview?.functions ?? []).map((fn) => ({
			...fn,
			source: resolve(dir, fn.source),
		})),
		usesProcessEnv,
		dotenv,
		files: Object.fromEntries(
			[
				resolvedPath,
				...(usesProcessEnv ? [] : [linkFile(dir), ...dotenvFiles(dir)]),
			].map((path) => [path, contents[path]]),
		),
		link: usesProcessEnv ? {} : parseLink(contents[linkFile(dir)]),
		setupCommand,
	};
}

/** The content of files by path, and `undefined` for one that doesn't exist. */
export type Files = Record<string, string | undefined>;

const readFile = (path: string): string | undefined =>
	existsSync(path) ? readFileSync(path, "utf8") : undefined;

export const readFiles = (paths: string[]): Files =>
	Object.fromEntries(paths.map((path) => [path, readFile(path)]));

export const haveChanged = (files: Files): boolean =>
	Object.entries(files).some(([path, content]) => readFile(path) !== content);

/** Whether `.neon` names another branch or project than when this was loaded. */
export function hasLeftBranch({ dir, files }: Project): boolean {
	const path = linkFile(dir);
	return path in files && readFile(path) !== files[path];
}

/** Without the copies when only the environment counts. */
export const environmentOf = ({
	usesProcessEnv,
}: Project): NodeJS.ProcessEnv =>
	usesProcessEnv ? shellEnvironment() : process.env;

/** Every variable of the branch that `neon.ts` implies. */
export const branchVariables = (project: Project): Variables =>
	readVariables(project, branchKeys(project));

const branchKeys = ({ config }: Project): string[] =>
	policyEnvKeys(resolveConfig(config, { name: "local", exists: false }));

/**
 * Fails when tests would run on two branches: some of the variables in `used`, which the tests
 * get, are from the dotenv files, and the environment replaces others. `neon verify` sets every
 * variable of a temporary branch, so none is from the files then. With `NEON_ENV_SOURCE=process`
 * any value of the environment is meant, and only one from the files is refused.
 */
export function assertTestEnvironment(
	project: Project,
	used: NodeJS.Dict<string>,
): void {
	const { dir, dotenv, usesProcessEnv } = project;
	const shell = shellEnvironment();
	const inFiles = parseDotenv(dir, readFiles(dotenvFiles(dir)));
	const expanded = expandDotenv(dir);
	const isFromFiles = (key: string) =>
		used[key] !== shell[key] &&
		(used[key] === inFiles[key] || used[key] === expanded[key]);
	if (usesProcessEnv) {
		const fromFiles = branchKeys(project).filter(
			(key) => used[key] && isFromFiles(key),
		);
		const missing = fromFiles.filter((key) => shell[key] === undefined);
		if (missing.length > 0)
			throw incompleteEnvironment(`does not set ${missing.join(", ")}`);
		if (fromFiles.length > 0) {
			throw new Error(
				`${ENV_SOURCE} is "process", but test.env takes ${fromFiles.join(", ")} from a dotenv file. Let the environment win there, as Vite's loadEnv does, or unset ${ENV_SOURCE}.`,
			);
		}
		return;
	}
	const { id } = NEON_ENV_VAR_KEYS.branch;
	const keys = branchKeys(project).filter((key) => dotenv[key]);
	// A value that only the tests have is on purpose, from `.env.test.local` or `vite.config.ts`.
	const overridden = keys.filter(
		(key) =>
			used[key] && used[key] !== dotenv[key] && used[key] === shell[key],
	);
	const isLinkedBranch = used[id] !== undefined && used[id] === dotenv[id];
	if (overridden.length > 0 && (isLinkedBranch || keys.some(isFromFiles)))
		throw overrideError(
			overridden,
			// The option refuses an environment that lacks one of them.
			branchKeys(project).every((key) => shell[key] !== undefined)
				? USE_ENVIRONMENT
				: "To test on another database, set it in test.env or in a loaded .env.test.local instead.",
		);
	// Start's copy of a value that Vite built from other variables.
	const replaced = keys.filter(
		(key) =>
			used[key] !== dotenv[key] &&
			used[key] === expanded[key] &&
			used[key] === process.env[key] &&
			shell[key] === undefined,
	);
	if (replaced.length > 0) throw ambiguousError(replaced);
}

const ambiguousError = (keys: string[]) =>
	new Error(
		`The server that renders the pages, and tests, would use another value of ${keys.join(", ")} than the Functions. It is from a dotenv file other than .env and .env.local, from another app that this process serves, or has a "$" that Vite replaces. Set it only in .env.local, without a "$", and serve each app in a process of its own.`,
	);

const overrideError = (keys: string[], hint: string) =>
	new Error(
		`Your environment overrides ${keys.join(", ")} with a value that is not the linked branch's. Unset it, or run \`neon env pull\` when the environment is right. ${hint}`,
	);

/** Fails after a checkout of another project whose branch has the same name. */
export function assertOwnVariables(project: Project, previous: Project): void {
	const { projectId } = project.link;
	const before = previous.link.projectId;
	const isOtherProject =
		projectId !== undefined && before !== undefined && projectId !== before;
	if (isOtherProject && project.branchId === previous.branchId) {
		throw new Error(
			`The Neon variables in ${project.dir} belong to the project that was linked before. Run \`neon env pull\`.`,
		);
	}
}

/** The variables that the URLs of the branch are made of. */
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
function readVariables(project: Project, keys: readonly string[]): Variables {
	const { dir, dotenv, link, setupCommand, usesProcessEnv } = project;
	const hasDotenv = Object.keys(dotenv).length > 0;
	const source: Record<string, string | undefined> = hasDotenv
		? dotenv
		: environmentOf(project);

	const missing = keys.filter((key) => !source[key]);
	if (missing.length > 0) {
		if (usesProcessEnv) {
			throw incompleteEnvironment(`does not set ${missing.join(", ")}`);
		}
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
			`The Neon variables in ${hasDotenv ? dir : "your environment"} belong to branch ${name || id}, and the linked branch is ${link.branch}. Run \`neon env pull\`.${hasDotenv ? "" : ` ${USE_ENVIRONMENT}`}`,
		);
	}
	const overridden = keys.filter(
		(key) => process.env[key] && process.env[key] !== source[key],
	);
	if (overridden.length > 0) {
		const shell = shellEnvironment();
		if (overridden.every((key) => shell[key] === undefined)) {
			throw ambiguousError(overridden);
		}
		throw overrideError(overridden, USE_ENVIRONMENT);
	}
	return Object.fromEntries(keys.map((key) => [key, source[key] ?? ""]));
}

/** Fails when a variable that a served Function requires is unset. */
export function assertServedEnvironment(
	{ config, setupCommand, usesProcessEnv }: Project,
	served: readonly ResolvedFunctionConfig[],
): void {
	const slugs = new Set(served.map(({ slug }) => slug));
	const functions = Object.entries(authoredFunctions(config) ?? {}).filter(
		([slug]) => slugs.has(slug),
	);
	const servedConfig = { functions: Object.fromEntries(functions) };
	if (!usesProcessEnv) {
		try {
			assertFunctionEnv(servedConfig, "development");
		} catch (error) {
			if (!setupCommand || !(error instanceof ConfigValidationError))
				throw error;
			throw new Error(
				`${error.message}\nIf you have not run \`${setupCommand}\` yet, run it first.`,
			);
		}
		return;
	}
	// `assertFunctionEnv` would advise setting them in `.env.local`. `neon.ts` can read a
	// variable of another name for a key, so the message can't name the variable.
	const missing = missingFunctionEnv(servedConfig, "development").map(
		({ key, slug }) => `"${key}" of the Function "${slug}"`,
	);
	if (missing.length > 0) {
		throw incompleteEnvironment(
			`has no value for ${missing.join(", ")} in neon.ts`,
		);
	}
}

const incompleteEnvironment = (problem: string) =>
	new Error(
		`${ENV_SOURCE} is "process", so .env, .env.local and .neon are not used, and the environment ${problem}. Set every variable there, or unset ${ENV_SOURCE}.`,
	);

function isEnvironmentComplete(): boolean {
	const source = process.env[ENV_SOURCE];
	if (!source) return false;
	if (source === "process") return true;
	throw new Error(
		`${ENV_SOURCE} is ${JSON.stringify(source)}. Set it to "process" to read the Neon variables only from the environment, or unset it.`,
	);
}

let evaluating: Promise<unknown> = Promise.resolve();

/**
 * `neon.ts` reads `process.env` while it is evaluated. A variable set by the shell wins. One
 * call at a time, because the variables are removed again afterwards.
 */
function withEnvironment<T>(
	variables: Variables,
	keepsCopies: boolean,
	run: () => Promise<T>,
): Promise<T> {
	const evaluate = async () => {
		const copies = keepsCopies ? {} : removeCopies();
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
			restoreCopies(copies);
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

const linkFile = (dir: string) => join(dir, ".neon");

function parseDotenv(dir: string, contents: Files): Variables {
	const variables: Variables = {};
	for (const path of dotenvFiles(dir)) {
		Object.assign(variables, parseEnv(contents[path] ?? ""));
	}
	// Bun and `process.loadEnvFile()` copy a file into the environment, so one in the repository
	// could turn the checks off for everybody.
	if (variables[ENV_SOURCE] !== undefined) {
		throw new Error(
			`A dotenv file in ${dir} sets ${ENV_SOURCE}, which only works in the environment. Remove it from the file.`,
		);
	}
	return variables;
}

function parseLink(content: string | undefined): Project["link"] {
	if (content === undefined) return {};
	const link: unknown = JSON.parse(content);
	if (typeof link !== "object" || link === null) return {};
	const read = (key: string) => {
		const value: unknown = Reflect.get(link, key);
		return typeof value === "string" ? value : undefined;
	};
	return {
		branch: read("branch") ?? read("branchId"),
		projectId: read("projectId"),
	};
}
