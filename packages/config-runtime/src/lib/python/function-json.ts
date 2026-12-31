import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The Python minor version every bundle is built for. The runtime refuses any other. */
export const BUNDLE_PYTHON_VERSION = "3.14";

/**
 * Write `.neon/function.json`, which tells the runtime which app to load. The runtime never
 * searches the bundle for an app, so this file is required.
 *
 * Format 1 is `{"format": 1, "app": "<module>:<attr>", "python": "3.14"}`. The runtime
 * ignores keys it doesn't know, so later versions can add some without a new format.
 */
export async function writeFunctionJson(
	bundleRoot: string,
	app: string,
): Promise<string> {
	const path = join(bundleRoot, ".neon", "function.json");
	await mkdir(join(bundleRoot, ".neon"), { recursive: true });
	await writeFile(path, functionJson(app));
	return path;
}

/** The file's contents, laid out as the runtime's documentation shows it. */
export function functionJson(app: string): string {
	return `{"format": 1, "app": ${JSON.stringify(app)}, "python": ${JSON.stringify(BUNDLE_PYTHON_VERSION)}}\n`;
}
