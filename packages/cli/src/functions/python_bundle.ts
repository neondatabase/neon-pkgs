import { dirname, isAbsolute, resolve } from "node:path";
import { resolveConfig, resolveFunctionEnv } from "@neon/config";
import {
	buildPythonFunctionBundle,
	type PythonBundleOptions,
} from "@neon/config-runtime";
import { log } from "../log.js";
import { loadProjectConfig, type ProjectLocation } from "../project.js";

export type DeclaredPythonFunction = {
	/** Absolute: neon.ts's `source` resolved against neon.ts's directory. */
	source: string;
	entrypoint?: string;
	build?: string;
	env: Record<string, string>;
};

/**
 * The python314 function neon.ts declares as `slug`, which `neon functions deploy`
 * takes its defaults from. Undefined without a neon.ts, or when neon.ts has no python314
 * function by that name. Unset function env is left out: only the declaration is read.
 */
export const declaredPythonFunction = async (
	slug: string,
	location: ProjectLocation = {},
): Promise<DeclaredPythonFunction | undefined> => {
	let loaded: Awaited<ReturnType<typeof loadProjectConfig>>;
	try {
		loaded = await loadProjectConfig({
			...location,
			unsetFunctionEnv: "omit",
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/Could not find a Neon config file/i.test(message))
			return undefined;
		throw err;
	}
	const resolved = resolveConfig(loaded.config, {
		name: "local",
		exists: false,
	});
	const fn = resolved.preview?.functions?.find((f) => f.slug === slug);
	if (fn?.runtime !== "python314") return undefined;
	const configDir = dirname(loaded.resolvedPath);
	return {
		source: isAbsolute(fn.source)
			? fn.source
			: resolve(configDir, fn.source),
		...(fn.entrypoint ? { entrypoint: fn.entrypoint } : {}),
		...(fn.build ? { build: fn.build } : {}),
		// What `neon deploy` gives the build too: literal values and the declared ones that
		// are set.
		env: {
			...fn.env,
			...resolveFunctionEnv(fn.envVars, "development").env,
		},
	};
};

export type PackagePythonFunctionOptions = Pick<
	PythonBundleOptions,
	"slug" | "source" | "entrypoint" | "build" | "env" | "exclude"
>;

/**
 * Package a python314 function for deploy with the CLI's pinned uv (or `NEON_UV`),
 * reporting each step and the build command's output on stderr. Shared by `neon deploy`
 * and `neon functions deploy`, so both build the same bundle.
 */
export const packagePythonFunction = async (
	options: PackagePythonFunctionOptions,
	build: typeof buildPythonFunctionBundle = buildPythonFunctionBundle,
): Promise<Uint8Array> => {
	let pending = "";
	const bundle = await build({
		...options,
		uvOverride: process.env.NEON_UV,
		onProgress: (line) => log.info("%s: %s", options.slug, line),
		onWarning: (warning) => log.warning("%s", warning),
		onBuildOutput: (chunk) => {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) log.info("  %s", line);
		},
	});
	if (pending) log.info("  %s", pending);
	return bundle.zip;
};
