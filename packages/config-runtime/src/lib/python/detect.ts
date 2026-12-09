import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
	ErrorCode,
	FUNCTION_SOURCE_ENTRIES,
	type FunctionRuntime,
	PlatformError,
} from "@neon/config";

/**
 * Files that mean "this is a Python project", but not one the CLI can package. Python
 * functions need a uv project, so each gets an error that says how to convert it.
 */
const NON_UV_PROJECT_FILES = ["requirements.txt", "setup.py", "Pipfile"];

/** The runtime a source suggests, and the file that decided it, to show the developer. */
export type SourceRuntime = {
	runtime: FunctionRuntime;
	/** For example `index.ts`, `pyproject.toml`, or a file source's own name. */
	found: string;
};

/**
 * The runtime a new function's source suggests, for `neon functions add` to propose and
 * the developer to confirm. Deploys and `neon dev` never call this: they use the
 * `runtime` in neon.ts, and a function without one is Node.
 *
 * A file is a Node entry. A directory with `index.ts`, `index.js` or `index.mjs` is Node,
 * and otherwise one with `pyproject.toml` is Python; `index.*` comes first because a Node
 * project may carry a pyproject.toml for its tooling. A directory that is clearly a Python
 * project but not a uv one fails with how to convert it. Anything else, such as a source
 * that doesn't exist yet, suggests nothing.
 */
export async function detectSourceRuntime(options: {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The function's `source`, as an absolute path. */
	source: string;
}): Promise<SourceRuntime | undefined> {
	const { slug, source } = options;
	if (await isFile(source))
		return { runtime: "nodejs24", found: basename(source) };
	if (!(await isDirectory(source))) return undefined;
	for (const entry of FUNCTION_SOURCE_ENTRIES) {
		if (await isFile(join(source, entry)))
			return { runtime: "nodejs24", found: entry };
	}
	if (await isFile(join(source, "pyproject.toml")))
		return { runtime: "python314", found: "pyproject.toml" };

	for (const name of NON_UV_PROJECT_FILES) {
		if (await isFile(join(source, name))) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				nonUvProjectMessage(slug, source, name),
			);
		}
	}
	return undefined;
}

function nonUvProjectMessage(
	slug: string,
	source: string,
	found: string,
): string {
	const where = displayPath(source);
	const addDependencies =
		found === "requirements.txt"
			? ["  uv add -r requirements.txt"]
			: [
					"  uv add <each dependency>",
					"",
					found === "Pipfile"
						? "(`pipenv requirements > requirements.txt` then `uv add -r requirements.txt` adds them in one go.)"
						: "(`uv add -r requirements.txt` adds them in one go from a requirements file.)",
				];
	return [
		`Function "${slug}": ${where} has a ${found} but no pyproject.toml. Python functions need a uv project: a pyproject.toml, with its dependencies locked in uv.lock.`,
		"",
		`Convert it by running, in ${where}:`,
		"",
		"  uv init --bare --python 3.14",
		...addDependencies,
		"",
		"Then commit pyproject.toml and uv.lock.",
	].join("\n");
}

/**
 * The `uv.lock` for a Python function: in its directory, or the nearest one above it, which
 * is where a uv workspace keeps the lock for all its members. The search stops at the
 * repository root (the first directory with a `.git`) or the filesystem root.
 *
 * The CLI never writes the lock, so a missing one fails with what to run. Which lock is
 * found is only a starting point: uv itself checks, when it exports from that root, that the
 * function belongs to that workspace and that the lock is current.
 */
export async function findUvLock(options: {
	slug: string;
	/** The function's source directory, as an absolute path. */
	source: string;
}): Promise<string> {
	const start = resolve(options.source);
	// From the real directory, as uv looks: a symlinked source's lock is above its target.
	let current = await realpath(start).catch(() => start);
	for (;;) {
		const candidate = join(current, "uv.lock");
		if (await isFile(candidate)) return candidate;
		if (await exists(join(current, ".git"))) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	const where = displayPath(start);
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		[
			`Function "${options.slug}": no uv.lock in ${where} or the directories above it, up to ${current === start ? "this one" : displayPath(current)}.`,
			"The deploy installs exactly what uv.lock pins, and the CLI never writes it.",
			`Run \`uv lock\` in ${where} (or at the root of its uv workspace), then commit uv.lock.`,
		].join("\n"),
	);
}

/**
 * Refuse a deploy that would change a function's runtime. A function keeps the runtime it
 * was first deployed with for its whole life; changing language means a new function.
 *
 * `deployed` is the runtime the API reports for the function's deployments, or `undefined`
 * when the function doesn't exist yet or reports none.
 */
export function assertRuntimeUnchanged(options: {
	slug: string;
	deployed: string | undefined;
	local: FunctionRuntime;
}): void {
	const { slug, deployed, local } = options;
	if (deployed === undefined || deployed === local) return;
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		[
			`Function "${slug}" is deployed as ${deployed}, but neon.ts now makes it ${local}. A function's runtime can't change.`,
			`To move it to ${local}, add it under a new key in neon.ts, deploy that, and remove "${slug}" once nothing calls it.`,
		].join("\n"),
	);
}

/** Paths in messages are relative to where the command runs when that is shorter. */
function displayPath(path: string): string {
	const rel = relative(process.cwd(), path);
	if (rel === "") return ".";
	return rel.startsWith("..") || rel.length >= path.length
		? path
		: `./${rel}`;
}

async function isFile(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null))?.isFile() ?? false;
}

async function isDirectory(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}
