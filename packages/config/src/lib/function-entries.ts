/**
 * Search order for a directory `source` under esbuild. Shared by apply and
 * `neon function deploy --src`. `.mjs` is last so it never implies skip-esbuild.
 */
export const FUNCTION_SOURCE_ENTRIES = [
	"index.ts",
	"index.js",
	"index.mjs",
] as const;

export type FunctionSourceEntry = (typeof FUNCTION_SOURCE_ENTRIES)[number];

/**
 * The ASGI app a python314 function runs when neon.ts leaves out its `entrypoint`: `app`
 * in `main.py`, as `module:attr`. It is a fixed name, never a search, so a deploy always
 * knows what it runs.
 */
export const DEFAULT_PYTHON_ENTRYPOINT = "main:app";

/** Filenames the Functions runtime imports from the archive root. */
export const FUNCTION_ARCHIVE_ENTRIES = ["index.mjs", "index.js"] as const;

export type FunctionArchiveEntry = (typeof FUNCTION_ARCHIVE_ENTRIES)[number];

/** `existing` is names the caller counted as files, so a directory named `index.ts` cannot win. */
export const pickFunctionSourceEntry = (
	existing: Iterable<string>,
): FunctionSourceEntry | undefined => {
	const names = existing instanceof Set ? existing : new Set(existing);
	return FUNCTION_SOURCE_ENTRIES.find((name) => names.has(name));
};

export const isFunctionArchiveEntry = (
	name: string,
): name is FunctionArchiveEntry => name === "index.mjs" || name === "index.js";
