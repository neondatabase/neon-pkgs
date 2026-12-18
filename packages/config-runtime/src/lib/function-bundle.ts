import { basename, dirname } from "node:path";
import {
	ErrorCode,
	type FunctionBundle,
	PlatformError,
	packagesToStage,
	type ResolvedFunctionConfig,
} from "@neon/config";
import { bundleAsIs, resolveEsbuildEntry } from "./function-source.js";
import { zipFunctionFiles } from "./function-zip.js";
import {
	describeNativeFinding,
	findUndeclaredNativePackages,
} from "./native-detect.js";
import {
	type NativeTraceDeps,
	traceNativePackages,
} from "./native-packages.js";

/** Deploy-level ZIP. `@neon/config`'s FunctionBundler returns a file map. */
export type FunctionBundler = (
	fn: ResolvedFunctionConfig,
) => Promise<Uint8Array>;

/**
 * Prepended to the ESM bundle. Bundled dependencies are frequently CommonJS, but an ESM
 * output (`format: "esm"`) has no `require` / `__filename` / `__dirname` in scope — so any
 * bundled CJS code that calls `require(...)` would fail at load with
 * `Dynamic require of "x" is not supported`. Re-create those globals via `createRequire`
 * so CJS and ESM dependencies coexist in the single `index.mjs`.
 */
export const ESM_CJS_INTEROP_BANNER =
	"import{createRequire as ___cr}from'module';import{fileURLToPath as ___f}from'url';import{dirname as ___d}from'path';const require=___cr(import.meta.url);const __filename=___f(import.meta.url);const __dirname=___d(__filename);";

type FunctionBundleOptions = {
	nativeDeps?: Partial<NativeTraceDeps>;
	functionCacheDir?: string;
	/** Callers own advisory output because this library has no output sink. */
	onWarning?: (message: string) => void;
	/** For a python314 function: a uv binary to use instead of downloading the pinned one. */
	uvOverride?: string;
};

/**
 * Honors `fn.bundler`, and packages a python314 function with
 * {@link buildPythonFunctionBundle}. The packaged CLI never calls this — it injects its
 * own bundler so esbuild stays out of the pkg graph.
 */
export async function buildFunctionBundle(
	fn: ResolvedFunctionConfig,
	options: FunctionBundleOptions = {},
): Promise<Uint8Array> {
	const files = await buildFunctionFiles(fn, options);
	return ArrayBuffer.isView(files) ? files : zipFunctionFiles(fn, files);
}

/**
 * The files a function deploys, before they are zipped. A python314 function is already an
 * archive, so it comes back as one.
 */
export async function buildFunctionFiles(
	fn: ResolvedFunctionConfig,
	options: FunctionBundleOptions = {},
): Promise<FunctionBundle | Uint8Array> {
	if (fn.runtime === "python314") {
		const { buildPythonFunctionBundle, pythonBundleOptionsFor } =
			await import("./python/bundle.js");
		const bundle = await buildPythonFunctionBundle({
			...pythonBundleOptionsFor(fn),
			exclude: options.functionCacheDir ? [options.functionCacheDir] : [],
			uvOverride: options.uvOverride,
			onWarning: options.onWarning,
		});
		return bundle.zip;
	}
	const { bundler } = fn;
	if (bundler === undefined || bundler === "esbuild") {
		return bundleWithEsbuild(fn, options);
	}
	return bundler === "none" ? bundleAsIs(fn, options) : bundler(fn);
}

/**
 * Source maps are omitted because Functions does not enable them and they only
 * enlarge archives.
 */
const bundleWithEsbuild = async (
	fn: ResolvedFunctionConfig,
	options: FunctionBundleOptions = {},
): Promise<FunctionBundle> => {
	const entry = await resolveEsbuildEntry(fn.source);
	const esbuild = await loadEsbuild();
	const externalPackages = fn.externalPackages ?? [];
	const staged = packagesToStage(externalPackages);
	const onWarning = options.onWarning ?? (() => {});
	const projectDir = dirname(entry);

	let result: Awaited<ReturnType<typeof esbuild.build>>;
	try {
		result = await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			write: false,
			// Emit `index.mjs`: the Functions runtime imports the archive's entry by the
			// conventional `index.{js,mjs}` name, and `.mjs` makes Node load the ESM output
			// directly. (With `write: false` and no outfile, esbuild would label the buffer
			// `<stdout>`.) No `sourcemap` — see the doc comment above for why.
			outfile: "index.mjs",
			minify: true,
			format: "esm",
			platform: "node",
			// Bundle dependencies into the entry so the deployed archive is self-contained
			// (the Functions runtime has no node_modules). Node built-ins stay external on
			// `platform: "node"`. The banner re-creates require/__filename/__dirname so
			// bundled CommonJS deps work inside the ESM output.
			banner: { js: ESM_CJS_INTEROP_BANNER },
			// Packages the policy declared unbundleable. Their imports survive into the
			// bundle instead of being followed; whether they then resolve at runtime depends
			// on `includeFiles`, which is acted on below. Both modes are external here.
			external: externalPackages.map((pkg) => pkg.name),
			// Reveals which packages were bundled in, so an undeclared native dependency can
			// be reported. Costs nothing here — esbuild is already running.
			metafile: true,
			logLevel: "silent",
		});
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : String(cause);
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				`Failed to bundle function "${fn.slug}" from ${entry}.`,
				detail,
			].join(" "),
			{ cause },
		);
	}

	const entries: Record<string, Uint8Array> = {};
	// `write: false` guarantees `outputFiles`, but the type is optional — guard for safety.
	for (const file of result.outputFiles ?? []) {
		// esbuild returns absolute output paths; archive them under their basename
		// (`index.mjs`) so the bundle layout is stable regardless of cwd.
		entries[basename(file.path)] = file.contents;
	}

	// Only reachable on a successful build, which is the point: `sharp` and its kind bundle
	// cleanly and fail at invoke, so this is exactly the case nothing else catches. A build
	// that throws has already failed loudly with esbuild's own diagnostic.
	for (const finding of findUndeclaredNativePackages({
		metafile: result.metafile,
		declared: externalPackages.map((pkg) => pkg.name),
		projectDir,
	})) {
		onWarning(describeNativeFinding(fn.slug, finding));
	}

	if (staged.length === 0) return entries;

	const traced = await traceNativePackages({
		slug: fn.slug,
		packages: staged,
		// The user's project, located from their entry — where their resolved versions are
		// read from. Only versions: the files themselves come from the staging install.
		projectDir,
		...(options.nativeDeps ? { deps: options.nativeDeps } : {}),
	});
	for (const warning of traced.warnings) onWarning(warning);
	// Keys carry their `node_modules/...` path, so the archive reproduces the tree layout a
	// `.node` addon needs to find its sibling libraries. Do not flatten these.
	return Object.assign(entries, traced.entries);
};

type EsbuildModule = {
	build: (opts: Record<string, unknown>) => Promise<{
		outputFiles?: readonly { path: string; contents: Uint8Array }[];
		metafile?: { inputs?: Record<string, unknown> };
	}>;
};

const loadEsbuild = async (): Promise<EsbuildModule> => {
	// A literal module name would let Rollup and pkg snapshot esbuild's native binary.
	const name = ["es", "build"].join("");
	try {
		return (await import(name)) as EsbuildModule;
	} catch (cause) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			[
				"Deploying Neon Functions requires `esbuild`, which could not be loaded.",
				"It is a dependency of @neon/config-runtime — reinstall your dependencies (`pnpm install` / `npm install`).",
			].join(" "),
			{ cause },
		);
	}
};
