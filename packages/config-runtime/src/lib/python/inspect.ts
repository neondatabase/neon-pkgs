import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isPlatformError } from "@neon/config";
import { describeWsgiApp, type FoundApp, findApp } from "./app.js";
import { findUvLock } from "./detect.js";
import { ensurePinnedUv, ensureUvPython, type UvDownload } from "./uv.js";

export type PythonProjectInspection = {
	/** The project's `uv.lock`, or why there is none. A deploy needs one. */
	lock: { path: string } | { missing: string };
	/** The app found (or the given entrypoint, checked), or why none was found. */
	app: FoundApp | { error: string };
	/** Set for an app the runtime refuses to load until it is wrapped: Flask, Django's WSGI handler. */
	wsgiWarning?: string;
};

/**
 * Look at a Python project once, when it is added to neon.ts as a function, so the developer
 * can confirm what to write: its app (with the framework that creates it) and whether it is
 * ready to deploy. Deploys never call this; they use what neon.ts says.
 *
 * Nothing of the project's runs: the app is found by parsing (see {@link findApp}). A
 * failure to find the app, or a missing lock, is reported rather than thrown, since the
 * developer can still name the app or lock the project.
 */
export async function inspectPythonProject(options: {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** The project's directory, as an absolute path. */
	source: string;
	/** A Python 3.14 to parse with, from {@link ensureCliPython}. */
	python: string;
	/** An entrypoint the developer gave, to check instead of searching for one. */
	entrypoint?: string | undefined;
}): Promise<PythonProjectInspection> {
	const { slug, source } = options;
	const lock = await findUvLock({ slug, source }).then(
		(path) => ({ path }),
		(error: unknown) => {
			if (isPlatformError(error)) return { missing: error.message };
			throw error;
		},
	);
	// A `src/` layout's modules are importable once the project is installed, which a
	// deploy does only for a packaged project (its .pth); otherwise only the project's own
	// directory is on sys.path, so that is all that is searched.
	const src = join(source, "src");
	const pyproject = await readFile(
		join(source, "pyproject.toml"),
		"utf8",
	).catch(() => "");
	const roots =
		isPackagedProject(pyproject) &&
		(await stat(src).catch(() => null))?.isDirectory()
			? [src]
			: [];
	let app: PythonProjectInspection["app"];
	try {
		app = await findApp({
			slug,
			python: options.python,
			root: source,
			entrypoint: options.entrypoint,
			roots,
		});
	} catch (error) {
		if (!isPlatformError(error)) throw error;
		return { lock, app: { error: error.message } };
	}
	const wsgiWarning = describeWsgiApp(slug, app, source);
	return { lock, app, ...(wsgiWarning ? { wsgiWarning } : {}) };
}

/**
 * Whether uv treats the project as a package, as far as pyproject.toml says it plainly:
 * `tool.uv.package` when it is set, else whether there is a `[build-system]` table.
 */
export function isPackagedProject(pyproject: string): boolean {
	let section = "";
	let buildSystem = false;
	let packageSetting: boolean | undefined;
	for (const raw of pyproject.split(/\r?\n/)) {
		const line = raw.replace(/#.*$/, "").trim();
		const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
		if (header) {
			section = header[1] ?? "";
			if (section === "build-system") buildSystem = true;
			continue;
		}
		const setting = /^package\s*=\s*(true|false)$/.exec(line);
		if (section === "tool.uv" && setting)
			packageSetting = setting[1] === "true";
		const dotted = /^uv\.package\s*=\s*(true|false)$/.exec(line);
		if (section === "tool" && dotted) packageSetting = dotted[1] === "true";
	}
	return packageSetting ?? buildSystem;
}

export type CliUvOptions = {
	/** A uv binary to use instead of downloading the pinned one; the CLI passes `NEON_UV`. */
	uvOverride?: string | undefined;
	/** Called before uv is downloaded, which only happens once per machine. */
	onDownload?: (download: UvDownload) => void;
};

/** The CLI's pinned uv: `uvOverride`, or the pinned release, downloaded on first use. */
export function ensureCliUv(options: CliUvOptions = {}): Promise<string> {
	return ensurePinnedUv({
		override: options.uvOverride,
		...(options.onDownload ? { onDownload: options.onDownload } : {}),
	});
}

/**
 * The CLI's own Python 3.14, for reading Python projects: the pinned uv (see
 * {@link ensureCliUv}), then a uv-managed CPython 3.14 in the CLI's cache.
 */
export async function ensureCliPython(
	options: CliUvOptions = {},
): Promise<string> {
	return ensureUvPython({ uv: await ensureCliUv(options) });
}
