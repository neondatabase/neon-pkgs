import { existsSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { Plugin } from "vite";
import { readEndpoints } from "./endpoints.js";

const FUNCTIONS_MODULE = "virtual:neon/functions";
const ENDPOINTS_MODULE = "virtual:neon/endpoints";
const SERVER_DIRECTORIES = ["server", "functions"];

/**
 * Resolves what `@neon/vite/client` imports, and refuses server code in the browser. The
 * options are functions because Vite creates plugins before it knows the project.
 */
export function browserModules({
	api,
	functionUrls,
	projectDir,
}: {
	api: () => { name: string; path: string };
	functionUrls: () => Promise<Record<string, string>>;
	projectDir: () => string;
}): Plugin {
	/** The path of a file inside the project, and nothing for any other module. */
	const pathInProject = (id: string) => {
		if (id.startsWith("\0")) return;
		const [file = id] = id.split("?");
		const path = relative(projectDir(), file);
		return isAbsolute(path) || path.startsWith("..") ? undefined : path;
	};

	return {
		name: "neon:browser-modules",
		enforce: "pre",

		async resolveId(id, importer, options) {
			if (id === FUNCTIONS_MODULE || id === ENDPOINTS_MODULE)
				return `\0${id}`;
			if (!importer || this.environment.config.consumer !== "client")
				return;
			const from = pathInProject(importer);
			if (from === undefined || from.includes("node_modules")) return;

			const resolved = await this.resolve(id, importer, {
				...options,
				skipSelf: true,
			});
			const path = resolved && pathInProject(resolved.id);
			if (!path) return;
			const isApi = resolved.id.split("?")[0] === api().path;
			const [directory = ""] = path.split(sep);
			if (!isApi && !SERVER_DIRECTORIES.includes(directory)) return;
			this.error(
				`${from} imports ${path}, which only runs on the server. ${
					isApi
						? "Use `import type`, and `call` to send requests."
						: "Call a Function instead, or use `import type` for a type."
				}`,
			);
		},

		async load(id) {
			if (id === `\0${FUNCTIONS_MODULE}`) {
				return `export const functions = ${JSON.stringify(await functionUrls())};`;
			}
			if (id === `\0${ENDPOINTS_MODULE}`) {
				const { name, path } = api();
				if (!existsSync(path)) {
					const problem = `there is no API definition at ${name}. Create it, or set the \`api\` option of the neon() plugin.`;
					return `export const endpoints = {}, problem = ${JSON.stringify(problem)};`;
				}
				const { endpoints, files } = await readEndpoints(
					projectDir(),
					path,
				);
				for (const file of files) this.addWatchFile(file);
				return `export const endpoints = ${JSON.stringify(endpoints)}, problem = undefined;`;
			}
		},
	};
}
