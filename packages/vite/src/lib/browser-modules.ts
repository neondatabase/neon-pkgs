import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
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
	serverPaths,
}: {
	api: () => { name: string; path: string };
	functionUrls: () => Promise<Record<string, string>>;
	projectDir: () => string;
	/** `neon.ts` and the source of every Function, which can be a directory. */
	serverPaths: () => string[];
}): Plugin {
	/** The path of a file inside the project, and nothing for any other module. */
	const pathInProject = (id: string) => {
		if (id.startsWith("\0")) return;
		const [file = id] = id.split("?");
		const path = relative(projectDir(), file);
		return isAbsolute(path) || path.startsWith("..") ? undefined : path;
	};

	/** Says what is wrong with a module in the browser, and nothing when it may run there. */
	const serverCode = (id: string) => {
		const path = pathInProject(id);
		if (path === undefined) return;
		const isApi = path === pathInProject(api().path);
		const isServer = [...SERVER_DIRECTORIES, ...serverPaths()].some(
			(server) => {
				const file = pathInProject(resolve(projectDir(), server));
				return path === file || path.startsWith(`${file}${sep}`);
			},
		);
		if (!isApi && !isServer) return;
		return `${path}, which only runs on the server. ${
			isApi
				? "Use `import type`, and `call` to send requests."
				: "Call a Function instead, or use `import type` for a type."
		}`;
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
			const problem = resolved && serverCode(resolved.id);
			if (problem) this.error(`${from} imports ${problem}`);
		},

		async load(id) {
			if (this.environment.config.consumer === "client") {
				// The entry of a worker has no importer.
				const problem = serverCode(id);
				if (problem) this.error(`The browser loads ${problem}`);
			}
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
