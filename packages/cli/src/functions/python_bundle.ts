import {
	buildPythonFunctionBundle,
	type PythonBundleOptions,
} from "@neon/config-runtime";
import { log } from "../log.js";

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
