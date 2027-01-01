import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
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
	if (file === "") {
		throw new Error(
			"--file cannot be empty. Pass a path or omit --file to use the default.",
		);
	}
	// path.join concatenates a later absolute segment onto cwd, so `--file /abs/path`
	// would write under the working directory. resolve() keeps an absolute path as-is.
	if (file !== undefined) return resolve(location.cwd, file);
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
 * come from `envFiles`. Fails before a credential is created for a file that cannot be
 * written.
 */
export const resolveEnvFileTargets = (
	location: ProjectLocation & { cwd: string },
	file: string | undefined,
	listed: { entries: readonly string[]; neonTs: string } | undefined,
): { files: string[]; root?: string } => {
	if (file !== undefined || listed === undefined) {
		const target = resolveEnvFilePath(location, file);
		const problem = envFileProblem(target);
		if (problem !== undefined) {
			throw new Error(`Cannot write ${target}: ${problem}.`);
		}
		return { files: [target] };
	}
	const root = dirname(listed.neonTs);
	const ownFiles = [
		resolve(listed.neonTs),
		...(location.contextFile
			? [resolve(location.cwd, location.contextFile)]
			: []),
	];
	const files = listed.entries.map((entry) => {
		const target = resolve(root, entry);
		const problem =
			ownFiles.includes(target) ||
			[".gitignore", ".neon"].includes(basename(target))
				? `${target} is not a dotenv file`
				: envFileProblem(target, root);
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

/** `root` is the directory that the file has to stay inside. */
const envFileProblem = (target: string, root?: string): string | undefined => {
	const dir = dirname(target);
	const dirStat = statSync(dir, { throwIfNoEntry: false });
	if (dirStat === undefined) return `directory ${dir} does not exist`;
	if (!dirStat.isDirectory()) return `${dir} is not a directory`;
	const existing = existsSync(target);
	if (!existing && lstatSync(target, { throwIfNoEntry: false })) {
		// Writing through the link creates its target.
		return root === undefined
			? envFileProblem(resolve(dir, readlinkSync(target)))
			: `${target} is a symlink to a missing file`;
	}
	if (root !== undefined) {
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
 * (comments, blank lines, unrelated keys, multi-line values) and the file's existing order.
 * Keys present in both are updated in place; keys only in `updates` are appended. A non-existent file is
 * treated as empty. When `managedKeys` is given, any owned key on disk that is absent from
 * `updates` is removed. Returns the keys written and the (managed) keys removed.
 *
 * A file whose content stays the same is not written: dev servers such as Vite watch it, and
 * restart and reload every open page on each write.
 */
export const mergeEnvFile = (
	path: string,
	updates: Record<string, string>,
	options: MergeEnvOptions = {},
): { written: string[]; removed: string[] } => {
	const original = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	const { content, written, removed } = mergeEnvContent(
		original ?? "",
		updates,
		options,
	);
	if (content !== original) writeFileSync(path, content);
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
	const pulled = new Set(keys);

	// Owned keys the current pull did not produce: stale Neon-managed vars to prune. Anything
	// not in `managedKeys` is always kept, so a user's own lines are never removed.
	const stale = new Set(
		[...(options.managedKeys ?? [])].filter((key) => !pulled.has(key)),
	);

	if (keys.length === 0 && stale.size === 0) {
		return { content: original, written: [], removed: [] };
	}

	const remaining = new Set(keys);
	const removed: string[] = [];

	// Walk the file: drop stale owned entries, update existing keys in place (so their position
	// and any surrounding comments are preserved), and pass everything else through untouched.
	// Every assignment of a pulled key is rewritten: dotenv readers take the last one, so a
	// stale duplicate below the first would win.
	const updatedLines: string[] = [];
	for (const entry of entriesOf(original.split("\n"))) {
		if (entry.key !== null && stale.has(entry.key)) {
			removed.push(entry.key);
			continue;
		}
		if (entry.key !== null && pulled.has(entry.key)) {
			remaining.delete(entry.key);
			updatedLines.push(formatLine(entry.key, updates[entry.key]));
			continue;
		}
		updatedLines.push(...entry.lines);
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
 * silently load nothing). Lines may end in LF or CRLF, and a quoted value may span lines.
 * Double, single and backtick quotes are stripped, and `\"`, `\\`, `\n` and `\r` are
 * unescaped inside double quotes, matching the quoting {@link mergeEnvFile} writes. Comments,
 * blank lines, and non-assignment lines are ignored, and so is a `#` comment after a value:
 * after the closing quote of a quoted value, or after whitespace in any other value, as dotenv
 * reads it. A `#` that no whitespace precedes stays in an unquoted value (`p#ss`).
 */
export const readEnvFile = (path: string): Record<string, string> => {
	if (!existsSync(path)) {
		throw new Error(`Env file not found: ${path}`);
	}
	const lines = readFileSync(path, "utf8").split(/\r?\n/);
	// fromEntries defines own properties, so a `__proto__` key stays a key.
	return Object.fromEntries(
		entriesOf(lines).flatMap(({ key, lines }) =>
			key === null ? [] : [[key, valueOf(lines)]],
		),
	);
};

/** One dotenv entry: an assignment, which spans lines when its quoted value does, or any other line. */
type EnvEntry = { key: string | null; lines: string[] };

const entriesOf = (lines: string[]): EnvEntry[] => {
	const entries: EnvEntry[] = [];
	for (let start = 0; start < lines.length; start++) {
		const key = parseKey(lines[start]);
		const end =
			key === null ? start : (closingQuote(lines, start)?.line ?? start);
		entries.push({ key, lines: lines.slice(start, end + 1) });
		start = end;
	}
	return entries;
};

/**
 * Where the value an assignment opens with `"`, `'` or `` ` `` closes, by dotenv's rule: the
 * value can end at any of its quotes up to the first one no backslash precedes, and ends at the
 * last of them that only whitespace or a `#` comment follows on its line. `null` when the value
 * opens with no quote or has no such closing quote; the assignment is then its own line.
 */
const closingQuote = (
	lines: string[],
	start: number,
): { line: number; index: number } | null => {
	const line = lines[start];
	const value = line.slice(line.indexOf("=") + 1);
	const open = line.length - value.trimStart().length;
	const quote = line[open];
	if (quote !== '"' && quote !== "'" && quote !== "`") return null;
	const closings: { line: number; index: number }[] = [];
	scan: for (let next = start; next < lines.length; next++) {
		const text = lines[next];
		for (
			let index = next === start ? open + 1 : 0;
			index < text.length;
			index++
		) {
			if (text[index] !== quote) continue;
			closings.push({ line: next, index });
			if (text[index - 1] !== "\\") break scan;
		}
	}
	const closing = closings
		.reverse()
		.find(({ line, index }) =>
			/^\s*(?:#|$)/.test(lines[line].slice(index + 1)),
		);
	return closing ?? null;
};

/**
 * Load a dotenv file into `process.env` so values are available to anything read later
 * (e.g. a `neon.ts` whose function `env` values come from `process.env.X`). Existing
 * `process.env` entries are **not** overridden — an already-exported var wins over the
 * file, matching dotenv's default. Returns the keys that were applied.
 */
export const loadEnvFileIntoProcess = (path: string): string[] =>
	loadEnvFileWithSources(path).applied;

/** Policy evaluation uses the merged env, but a credential must come from one source. */
export const loadEnvFileWithSources = (path: string) => {
	const parsed = readEnvFile(path);
	const shell = { ...process.env };
	const applied: string[] = [];
	for (const [key, value] of Object.entries(parsed)) {
		if (process.env[key] === undefined) {
			process.env[key] = value;
			applied.push(key);
		}
	}
	return { applied, sources: [parsed, shell] };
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
 * The value of an assignment entry {@link parseKey} matched, which starts after the first `=`
 * (the key and `export` cannot contain one). A quoted value ends at its closing quote
 * ({@link closingQuote}), and a line wrapped in matching quotes is one value even when a quote
 * inside it closes early (`'It's #1'`); any other value ends at a `#` that whitespace precedes.
 * Mirrors {@link formatLine}, which quotes every value holding whitespace or a `#`.
 */
const valueOf = (lines: string[]): string => {
	const start = lines[0].indexOf("=") + 1;
	const closing = closingQuote(lines, 0);
	if (closing !== null) {
		const quoted = [
			...lines.slice(0, closing.line),
			lines[closing.line].slice(0, closing.index + 1),
		].join("\n");
		return unquote(quoted.slice(start).trimStart());
	}
	const bare = lines[0].slice(start);
	if (/^\s*(["'`]).+\1\s*$/s.test(bare)) return unquote(bare.trim());
	const comment = bare.search(/\s#/);
	return unquote((comment === -1 ? bare : bare.slice(0, comment)).trim());
};

const UNESCAPE: Record<string, string> = {
	"\\": "\\",
	'"': '"',
	n: "\n",
	r: "\r",
};

/** Strip matching surrounding quotes and unescape {@link UNESCAPE} inside double quotes. */
const unquote = (value: string): string => {
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		return value
			.slice(1, -1)
			.replace(/\\(["\\nr])/g, (_, char: string) => UNESCAPE[char]);
	}
	const quote = value[0];
	if (
		value.length >= 2 &&
		(quote === "'" || quote === "`") &&
		value.endsWith(quote)
	) {
		return value.slice(1, -1);
	}
	return value;
};

const ESCAPE: Record<string, string> = {
	"\\": "\\\\",
	'"': '\\"',
	"\n": "\\n",
	"\r": "\\r",
};

/**
 * Render a `KEY=value` line. The value is wrapped in double quotes when it contains
 * characters that would otherwise break parsing (whitespace, `#`, any quote, `=`), with inner
 * quotes and backslashes escaped and line breaks written as `\n` / `\r`, so every value
 * stays on one line. dotenv and `@next/env` decode `\n` and `\r` inside double quotes too.
 */
const formatLine = (key: string, value: string): string => {
	const needsQuotes = /[\s#"'`=]/.test(value);
	if (!needsQuotes) return `${key}=${value}`;
	const escaped = value.replace(/[\\"\n\r]/g, (char) => ESCAPE[char]);
	return `${key}="${escaped}"`;
};

/** Drop trailing blank lines so we don't accumulate them across repeated merges. */
const trimTrailingBlank = (lines: string[]): string[] => {
	const out = [...lines];
	while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
	return out;
};
