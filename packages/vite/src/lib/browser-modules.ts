import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";
import type { BrowserUrls } from "./build-urls.js";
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
	isApiForwarded,
	projectDir,
	serverPaths,
}: {
	api: () => { name: string; path: string };
	functionUrls: () => Promise<BrowserUrls>;
	/** The host of the page serves everything but `/api/*` itself. */
	isApiForwarded: () => boolean;
	projectDir: () => string;
	/** `neon.ts` and the source of every Function, which can be a directory. */
	serverPaths: () => string[];
}): Plugin {
	/** Says what is wrong with a module in the browser, and nothing when it may run there. */
	const serverCode = (id: string) => {
		if (id.startsWith("\0")) return;
		const file = toPath(id);
		const isApi = file === api().path;
		const isServer = [...SERVER_DIRECTORIES, ...serverPaths()]
			.map((path) => resolve(projectDir(), path))
			// The source of a Function can be the directory that also holds the frontend.
			.some((path) => holds(path, file) && !holds(path, projectDir()));
		if (!isApi && !isServer) return;
		return `${relative(projectDir(), file)}, which only runs on the server. ${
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
			if (importer.startsWith("\0") || importer.includes("node_modules"))
				return;
			const resolved = await this.resolve(id, importer, {
				...options,
				skipSelf: true,
			});
			const problem = resolved && serverCode(resolved.id);
			if (problem) {
				const from = relative(projectDir(), toPath(importer));
				this.error(`${from} imports ${problem}`);
			}
			return resolved;
		},

		async load(id) {
			if (this.environment.config.consumer === "client") {
				// The entry of a worker has no importer.
				const problem = serverCode(id);
				if (problem) this.error(`The browser loads ${problem}`);
			}
			if (id === `\0${FUNCTIONS_MODULE}`) {
				const { functions, apiByOrigin, apiOnServer } =
					await functionUrls();
				const isServer = this.environment.config.consumer === "server";
				return `export const functions = ${JSON.stringify(functions)}, apiByOrigin = ${JSON.stringify(apiByOrigin)}, apiOnServer = ${isServer ? JSON.stringify(apiOnServer) : undefined};`;
			}
			if (id === `\0${ENDPOINTS_MODULE}`) {
				const checksFields = this.environment.mode === "dev";
				const constants = `export const checksFields = ${checksFields}`;
				const { name, path } = api();
				if (!existsSync(path)) {
					const problem = `there is no API definition at ${name}. Create it, or set the \`api\` option of the neon() plugin.`;
					return `${constants}, endpoints = {}, problem = ${JSON.stringify(problem)};`;
				}
				const { endpoints, files } = await readEndpoints(
					projectDir(),
					path,
					{ withShapes: checksFields },
				);
				for (const file of files) this.addWatchFile(file);
				for (const [endpoint, { path }] of Object.entries(endpoints)) {
					if (isApiForwarded() && !path.startsWith("/api/")) {
						this.error(
							`The endpoint ${endpoint} in ${name} is on ${path}. neon.ts has no Function "web", so another host serves the pages and forwards only /api/* to "api". Start the path with /api/.`,
						);
					}
				}
				return `${constants}, endpoints = ${JSON.stringify(endpoints)}, problem = undefined;`;
			}
		},
	};
}

/** The file of a module ID, which Vite writes with `/` on Windows too. */
const toPath = (id: string) => resolve(id.split("?")[0] ?? id);

const holds = (path: string, file: string) =>
	file === path || file.startsWith(`${path}${sep}`);
