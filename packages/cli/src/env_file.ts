import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ProjectLocation, projectDir } from "./project.js";

/** Nuxt's CLI loads only `.env` unless `--dotenv` names another file. */
const NUXT_CONFIG_FILENAMES = [
	"nuxt.config.ts",
	"nuxt.config.mts",
	"nuxt.config.cts",
	"nuxt.config.js",
	"nuxt.config.mjs",
	"nuxt.config.cjs",
];

/**
 * Default dotenv file `env pull` writes to: an existing `.env`, else an existing
 * `.env.local` (update where secrets already live). With neither, `.env` in a Nuxt app
 * and `.env.local` otherwise, matching the `vercel env pull` convention. An explicit
 * `--file` always wins over this and is relative to `cwd`.
 */
export const resolveEnvFilePath = (
	location: ProjectLocation & { cwd: string },
	file?: string,
): string => {
	// path.join concatenates a later absolute segment onto cwd, so `--file /abs/path`
	// would write under the working directory. resolve() keeps an absolute path as-is.
	if (file) return resolve(location.cwd, file);
	const dir = projectDir(location);
	const dotenv = join(dir, ".env");
	const local = join(dir, ".env.local");
	if (existsSync(dotenv)) return dotenv;
	if (existsSync(local)) return local;
	const isNuxt = NUXT_CONFIG_FILENAMES.some((name) =>
		existsSync(join(dir, name)),
	);
	return isNuxt ? dotenv : local;
};

/**
 * The files `env pull` writes: `--file`, else every `envFiles` entry resolved for the
 * branch (relative to `neonTs`, already checked to stay inside its directory), else
 * {@link resolveEnvFilePath}'s default. `root` is the neon.ts directory when the files
 * come from `envFiles`. Fails before anything is resolved or minted when an entry cannot
 * be written, since a pull may revoke the credential the files held.
 */
export const resolveEnvFileTargets = (
	location: ProjectLocation & { cwd: string },
	file: string | undefined,
	listed: { entries: readonly string[]; neonTs: string } | undefined,
): { files: string[]; root?: string } => {
	if (file !== undefined || listed === undefined) {
		return { files: [resolveEnvFilePath(location, file)] };
	}
	const root = dirname(listed.neonTs);
	const files = listed.entries.map((entry) => {
		const target = resolve(root, entry);
		const problem = envFileProblem(target, root);
		if (problem !== undefined) {
			throw new Error(
				`Cannot write envFiles entry "${entry}" in ${listed.neonTs}: ${problem}. ` +
					"Fix it, or remove the entry from envFiles.",
			);
		}
		return target;
	});
	return { files, root };
};

const envFileProblem = (target: string, root: string): string | undefined => {
	const dir = dirname(target);
	const dirStat = statSync(dir, { throwIfNoEntry: false });
	if (dirStat === undefined) return `directory ${dir} does not exist`;
	if (!dirStat.isDirectory()) return `${dir} is not a directory`;
	const existing = existsSync(target);
	if (!existing && lstatSync(target, { throwIfNoEntry: false })) {
		return `${target} is a symlink to a missing file`;
	}
	// The schema checks the path as written; a symlink can still lead outside.
	const realRoot = realpathSync(root);
	const real = realpathSync(existing ? target : dir);
	const fromRoot = relative(realRoot, real);
	if (
		fromRoot === ".." ||
		fromRoot.startsWith(`..${sep}`) ||
		isAbsolute(fromRoot)
	) {
		return `${existing ? target : dir} resolves to ${real}, outside ${realRoot}`;
	}
	if (existing && statSync(target).isDirectory()) {
		return `${target} is a directory`;
	}
	try {
		accessSync(existing ? target : dir, constants.W_OK);
	} catch {
		return `${existing ? target : dir} is not writable`;
	}
	return undefined;
};

/**
 * The dotenv files `neon dev` loads by default, in load order: the project directory's
 * `.env`, then `.env.local`, whose values override it. Missing files are skipped.
 */
export const defaultDevEnvFiles = (
	location: ProjectLocation & { cwd: string },
): string[] => {
	const dir = projectDir(location);
	return [join(dir, ".env"), join(dir, ".env.local")].filter((path) =>
		existsSync(path),
	);
};

/**
 * Options for {@link mergeEnvFile} / {@link mergeEnvContent}.
 */
export type MergeEnvOptions = {
	/**
	 * Keys the writer *owns*, so any that appear on disk but are absent from `updates` are
	 * removed (rather than preserved). Used by `env pull` to prune Neon-managed vars the
	 * branch no longer has — e.g. `NEON_AUTH_*` / `NEON_DATA_API_*` left behind after the
	 * working directory is pointed at a project/branch without those features. Keys outside
	 * this set are always preserved, so a user's own lines are never touched.
	 */
	managedKeys?: Iterable<string>;
};

/**
 * Merge `updates` into the dotenv content at `path`, preserving every other line
 * (comments, blank lines, unrelated keys) and the file's existing order. Keys present in
 * both are updated in place; keys only in `updates` are appended. A non-existent file is
 * treated as empty. When `managedKeys` is given, any owned key on disk that is absent from
 * `updates` is removed. Returns the keys written and the (managed) keys removed.
 */
export const mergeEnvFile = (
	path: string,
	updates: Record<string, string>,
	options: MergeEnvOptions = {},
): { written: string[]; removed: string[] } => {
	const original = existsSync(path) ? readFileSync(path, "utf8") : "";
	const { content, written, removed } = mergeEnvContent(
		original,
		updates,
		options,
	);
	writeFileSync(path, content);
	return { written, removed };
};

/**
 * Pure core of {@link mergeEnvFile}: takes the current file content and the updates, and
 * returns the new content plus which keys were written / removed. Kept side-effect-free so
 * it can be unit-tested without touching the filesystem.
 */
export const mergeEnvContent = (
	original: string,
	updates: Record<string, string>,
	options: MergeEnvOptions = {},
): { content: string; written: string[]; removed: string[] } => {
	const keys = Object.keys(updates);

	// Owned keys the current pull did not produce: stale Neon-managed vars to prune. Anything
	// not in `managedKeys` is always kept, so a user's own lines are never removed.
	const stale = new Set(
		[...(options.managedKeys ?? [])].filter((key) => !(key in updates)),
	);

	if (keys.length === 0 && stale.size === 0) {
		return { content: original, written: [], removed: [] };
	}

	const remaining = new Set(keys);
	const removed: string[] = [];
	const lines = original === "" ? [] : original.split("\n");

	// Walk the file: drop stale owned lines, update existing keys in place (so their position
	// and any surrounding comments are preserved), and pass everything else through untouched.
	const updatedLines: string[] = [];
	for (const line of lines) {
		const key = parseKey(line);
		if (key !== null && stale.has(key)) {
			removed.push(key);
			continue;
		}
		if (key !== null && remaining.has(key)) {
			remaining.delete(key);
			updatedLines.push(formatLine(key, updates[key]));
			continue;
		}
		updatedLines.push(line);
	}

	// Append keys that weren't already present, in the order they were given.
	const appended = keys
		.filter((key) => remaining.has(key))
		.map((key) => formatLine(key, updates[key]));

	const body = trimTrailingBlank(updatedLines);
	const content = [...body, ...appended].join("\n");
	return {
		// A dotenv file ends with a trailing newline.
		content: content === "" ? "" : `${content}\n`,
		written: keys,
		removed,
	};
};

/**
 * Read a dotenv file at `path` into a plain `{ KEY: value }` map. A non-existent file is an
 * error (callers pass an explicit `--env` path, so a typo should fail loudly rather than
 * silently load nothing). Quotes are stripped and `\"` / `\\` unescaped, matching the
 * quoting {@link mergeEnvFile} writes. Comments, blank lines, and non-assignment lines are
 * ignored.
 */
export const readEnvFile = (path: string): Record<string, string> => {
	if (!existsSync(path)) {
		throw new Error(`Env file not found: ${path}`);
	}
	const out: Record<string, string> = {};
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const parsed = parseAssignment(line);
		if (parsed) out[parsed.key] = parsed.value;
	}
	return out;
};

/**
 * Load a dotenv file into `process.env` so values are available to anything read later
 * (e.g. a `neon.ts` whose function `env` values come from `process.env.X`). Existing
 * `process.env` entries are **not** overridden — an already-exported var wins over the
 * file, matching dotenv's default. Returns the keys that were applied.
 */
export const loadEnvFileIntoProcess = (path: string): string[] => {
	const parsed = readEnvFile(path);
	const applied: string[] = [];
	for (const [key, value] of Object.entries(parsed)) {
		if (process.env[key] === undefined) {
			process.env[key] = value;
			applied.push(key);
		}
	}
	return applied;
};

/**
 * Extract the variable name from a dotenv line, or `null` for comments / blank lines / any
 * line that isn't a `KEY=value` assignment. Tolerates a leading `export ` and surrounding
 * whitespace, matching common `.env` styles.
 */
const parseKey = (line: string): string | null => {
	const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
	return match ? match[1] : null;
};

/**
 * Parse a `KEY=value` dotenv line into its key and unquoted value, or `null` for
 * comments / blank lines / non-assignments. Mirrors {@link formatLine}'s quoting.
 */
const parseAssignment = (
	line: string,
): { key: string; value: string } | null => {
	const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(
		line,
	);
	const key = match?.[1];
	const raw = match?.[2];
	if (key === undefined || raw === undefined) return null;
	return { key, value: unquote(raw.trim()) };
};

/** Strip matching surrounding quotes and unescape `\"` / `\\` inside double quotes. */
const unquote = (value: string): string => {
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1);
	}
	return value;
};

/**
 * Render a `KEY=value` line. The value is wrapped in double quotes when it contains
 * characters that would otherwise break parsing (spaces, `#`, quotes, `=`), with inner
 * quotes/backslashes escaped — Neon connection strings and URLs are safe either way, but
 * quoting defensively avoids surprises for tools that re-parse the file.
 */
const formatLine = (key: string, value: string): string => {
	const needsQuotes = /[\s#"'=]/.test(value);
	if (!needsQuotes) return `${key}=${value}`;
	const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	return `${key}="${escaped}"`;
};

/** Drop trailing blank lines so we don't accumulate them across repeated merges. */
const trimTrailingBlank = (lines: string[]): string[] => {
	const out = [...lines];
	while (out.length > 0 && out[out.length - 1]?.trim() === "") out.pop();
	return out;
};
