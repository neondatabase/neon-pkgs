import { existsSync } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
	ErrorCode,
	FUNCTION_ARCHIVE_ENTRIES,
	FUNCTION_SOURCE_ENTRIES,
	type FunctionBundle,
	isFunctionArchiveEntry,
	PlatformError,
	pickFunctionSourceEntry,
	type ResolvedFunctionConfig,
} from "@neon/config";
import { unixMode } from "./function-zip.js";
import { fileHandleMode } from "./python/unix-modes.js";

export type UnbundledVia = "none" | "no-bundle";

/** A file is the entry. A directory is searched in {@link FUNCTION_SOURCE_ENTRIES} order; only real files count. */
export async function resolveEsbuildEntry(source: string): Promise<string> {
	let sourceStat: Awaited<ReturnType<typeof stat>>;
	try {
		sourceStat = await stat(source);
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function source ${source} does not exist.`,
			{ cause },
		);
	}
	if (sourceStat.isFile()) return source;
	if (!sourceStat.isDirectory()) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function source ${source} is neither a file nor a directory.`,
		);
	}

	const present: string[] = [];
	await Promise.all(
		FUNCTION_SOURCE_ENTRIES.map(async (name) => {
			const candidate = join(source, name);
			const candidateStat = await stat(candidate).catch(() => null);
			if (candidateStat?.isFile()) present.push(name);
		}),
	);
	const picked = pickFunctionSourceEntry(present);
	if (picked === undefined) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`No entry file found in ${source}. Expected one of: ${FUNCTION_SOURCE_ENTRIES.join(", ")}.`,
		);
	}
	return join(source, picked);
}

/**
 * `"none"` / `--no-bundle`: zip `source` without esbuild. The archive root (or
 * the file's basename) must be `index.mjs` or `index.js`. TypeScript cannot ship unbundled.
 */
export async function bundleAsIs(
	fn: ResolvedFunctionConfig,
	options: { via?: UnbundledVia; functionCacheDir?: string } = {},
): Promise<FunctionBundle> {
	const via = options.via ?? "none";
	let sourceStat: Awaited<ReturnType<typeof stat>>;
	try {
		sourceStat = await stat(fn.source);
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${fn.slug}" bundler is "none" but its source ${fn.source} does not exist.`,
			{ cause },
		);
	}

	if (sourceStat.isDirectory()) {
		const entries: FunctionBundle = {};
		const rootReal = await realpath(fn.source);
		const cache = options.functionCacheDir;
		const cacheReal =
			cache && existsSync(cache) ? await realpath(cache) : undefined;
		await collectDirectory(
			fn.source,
			fn.source,
			entries,
			rootReal,
			cacheReal?.startsWith(rootReal + sep) ? cacheReal : undefined,
			[],
		);
		if (FUNCTION_ARCHIVE_ENTRIES.some((name) => name in entries)) {
			return entries;
		}
		if ("index.ts" in entries) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				typescriptUnbundledMessage(fn, via),
			);
		}
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${fn.slug}" source directory ${fn.source} has no entry module at its root ` +
				`(expected one of: ${FUNCTION_ARCHIVE_ENTRIES.join(", ")}). The Functions runtime imports the archive by that name.`,
		);
	}

	if (!sourceStat.isFile()) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function "${fn.slug}" source ${fn.source} is neither a file nor a directory.`,
		);
	}

	const name = basename(fn.source);
	if (name === "index.ts") {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			typescriptUnbundledMessage(fn, via),
		);
	}
	if (!isFunctionArchiveEntry(name)) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			via === "no-bundle"
				? `${fn.source} must be named index.mjs or index.js to ship with --no-bundle (got "${name}"). Omit --no-bundle to esbuild it, or rename the file.`
				: `Function "${fn.slug}" bundler is "none" but ${fn.source} is named "${name}". ` +
						`The Functions runtime imports index.mjs or index.js at the archive root.`,
		);
	}
	return { [name]: await readBundleFile(fn.source) };
}

// Node's error for a file over 2 GiB gives its size but not its name.
const nameTooLargeFile =
	(path: string) =>
	(cause: unknown): never => {
		if (
			cause instanceof RangeError &&
			"code" in cause &&
			cause.code === "ERR_FS_FILE_TOO_LARGE"
		) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				`${path} is over 2 GiB, too large to read. A deployed function may hold 1 GiB uncompressed. ` +
					"Move the file out of the function's source directory.",
				{ cause },
			);
		}
		throw cause;
	};

async function readBundleFile(path: string): Promise<Uint8Array> {
	// One handle for the bytes and the mode, so both describe the same file even if the
	// path is replaced while the bundle is read.
	const handle = await open(path, "r");
	try {
		const data = new Uint8Array(
			await handle.readFile().catch(nameTooLargeFile(path)),
		);
		// Keep the public file map byte-only. The mode follows these bytes, not the
		// path, so replacing a file cannot inherit its executable permission.
		Object.defineProperty(data, unixMode, {
			value: await fileHandleMode(handle, data),
		});
		return data;
	} finally {
		await handle.close();
	}
}

const typescriptUnbundledMessage = (
	fn: ResolvedFunctionConfig,
	via: UnbundledVia,
): string =>
	via === "no-bundle"
		? `TypeScript must be bundled. ${fn.source} has no index.mjs or index.js; omit --no-bundle to esbuild it, or emit one of those files.`
		: `Function "${fn.slug}" bundler is "none" but ${fn.source} is TypeScript. ` +
			`Use the default esbuild bundler, or emit index.mjs / index.js.`;

/**
 * Run at most `max` of the tasks given to the returned function at once; the rest wait
 * their turn, in order.
 */
export function concurrencyLimit(
	max: number,
): <T>(task: () => Promise<T>) => Promise<T> {
	let active = 0;
	// A queue read from `head`: `shift()` on an array this long (one entry per file still
	// waiting, up to 262,144) copies the whole array each time, which took seconds.
	let waiting: Array<() => void> = [];
	let head = 0;
	return async (task) => {
		if (active < max) active++;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		try {
			return await task();
		} finally {
			// A finished task hands its slot straight to the next one, so a task that
			// starts in between cannot take it too.
			if (head < waiting.length) {
				const next = waiting[head++];
				if (head === waiting.length) {
					waiting = [];
					head = 0;
				}
				next();
			} else {
				active--;
			}
		}
	};
}

/**
 * Directory packaging reads at most this many files at once. `readFile` keeps a file open
 * across several thread-pool steps, so starting every read in a tree of tens of thousands
 * of files together holds nearly all of them open at once, and passes the process's limit
 * on open files (EMFILE). The archive limits allow 262,144 files.
 */
const limitReads = concurrencyLimit(64);

async function collectDirectory(
	root: string,
	dir: string,
	entries: FunctionBundle,
	rootReal: string,
	cacheReal: string | undefined,
	stack: readonly string[],
): Promise<void> {
	const dirReal = await realpath(dir);
	if (dirReal === cacheReal || stack.includes(dirReal)) return;
	const nextStack = [...stack, dirReal];
	const dirents = await readdir(dir, { withFileTypes: true });
	await Promise.all(
		dirents.map(async (dirent) => {
			const abs = join(dir, dirent.name);
			if (dirent.isDirectory()) {
				await collectDirectory(
					root,
					abs,
					entries,
					rootReal,
					cacheReal,
					nextStack,
				);
				return;
			}
			if (dirent.isSymbolicLink()) {
				const targetReal = await assertSymlinkInsideSource(
					abs,
					root,
					rootReal,
				);
				if (cacheReal && targetReal.startsWith(cacheReal + sep)) return;
				const target = await stat(abs).catch(() => null);
				if (!target) return;
				if (target.isDirectory()) {
					await collectDirectory(
						root,
						abs,
						entries,
						rootReal,
						cacheReal,
						nextStack,
					);
					return;
				}
			}
			const key = relative(root, abs).split(sep).join("/");
			entries[key] = await limitReads(() => readBundleFile(abs));
		}),
	);
}

const assertSymlinkInsideSource = async (
	abs: string,
	root: string,
	rootReal: string,
): Promise<string> => {
	let targetReal: string;
	try {
		targetReal = await realpath(abs);
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function source ${root} contains a dangling symlink: ${abs}.`,
			{ cause },
		);
	}
	const escaped = relative(rootReal, targetReal);
	if (
		escaped === ".." ||
		escaped.startsWith(`..${sep}`) ||
		isAbsolute(escaped)
	) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Function source ${root} contains a symlink that points outside the directory: ${abs}.`,
		);
	}
	return targetReal;
};
