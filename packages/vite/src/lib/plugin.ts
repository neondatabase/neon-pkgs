import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { readEndpoints } from "./endpoints.js";
import { writeFrontendFunction } from "./frontend-function.js";
import { deployedUrls } from "./function-urls.js";
import { type DevFunctions, openDevFunctions } from "./open-dev-functions.js";
import {
	FRONTEND_FUNCTION,
	loadProject,
	type Project,
	projectFiles,
} from "./project.js";

export interface NeonOptions {
	/**
	 * The module that exports the Effect `HttpApi` of the Function `api`, relative to
	 * `neon.ts`. `call` needs it. Default `shared/api.ts`.
	 */
	api?: string;
}

const FUNCTIONS_MODULE = "virtual:neon/functions";
const ENDPOINTS_MODULE = "virtual:neon/endpoints";
const SERVER_DIRECTORIES = ["server", "functions"];

/** Running Functions by project, so that a restarted Vite server replaces its own. */
const running = new Map<string, DevFunctions>();

/**
 * Serves every Function in the closest `neon.ts` on its own localhost port, gives the browser
 * their URLs, and keeps server code out of the browser. When `neon.ts` declares a `web`
 * Function, the build also writes it, to serve the frontend.
 */
export function neon({ api = "shared/api.ts" }: NeonOptions = {}): Plugin {
	let config: ResolvedConfig;
	let project: Project;
	let devFunctions: DevFunctions | undefined;
	const byEnvironment = new WeakMap<object, DevFunctions>();
	const apiPath = () => resolve(project.dir, api);
	const pathInProject = (id: string) => {
		if (id.startsWith("\0")) return;
		const [file = id] = id.split("?");
		const path = relative(project.dir, file);
		return isAbsolute(path) || path.startsWith("..") ? undefined : path;
	};

	return {
		name: "neon",
		enforce: "pre",

		config: () => ({
			// The client imports virtual modules, which only this plugin can resolve.
			optimizeDeps: { exclude: ["@neon/vite"] },
			ssr: { noExternal: ["@neon/vite"] },
		}),

		async configResolved(resolved) {
			config = resolved;
			project = await loadProject(config.root);
		},

		async configureServer(server) {
			// Middleware mode has no origin of its own. Vitest runs Vite this way.
			if (!server.httpServer) return;

			// A restarted server is created before the old one closes, and needs its ports.
			await running.get(project.dir)?.close();
			const functions = await openDevFunctions(project, {
				logger: config.logger,
				tls: config.server.https,
			});
			devFunctions = functions;
			running.set(project.dir, functions);
			byEnvironment.set(server.environments.client, functions);

			const listen = server.listen.bind(server);
			server.listen = async (...args) => {
				const listening = await listen(...args);
				const urls = listening.resolvedUrls;
				const url = urls?.local[0] ?? urls?.network[0];
				if (url === undefined) throw new Error("Vite reported no URL");
				await functions.start(new URL(url).origin);
				for (const [slug, origin] of Object.entries(
					functions.origins,
				)) {
					config.logger.info(`[neon] ${slug} is on ${origin}`);
				}
				return listening;
			};

			const files = projectFiles(project);
			server.watcher.add(files);
			server.watcher.on("all", (_, path) => {
				if (files.includes(path)) void server.restart();
			});
		},

		async closeBundle() {
			await byEnvironment.get(this.environment)?.close();
		},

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
			const isApi = resolve(project.dir, path) === apiPath();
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
				const urls =
					devFunctions?.origins ?? (await deployedUrls(project));
				return `export const functions = ${JSON.stringify(urls)};`;
			}
			if (id === `\0${ENDPOINTS_MODULE}`) {
				if (!existsSync(apiPath())) {
					const problem = `there is no API definition at ${api}. Create it, or set the \`api\` option of the neon() plugin.`;
					return `export const endpoints = {}, problem = ${JSON.stringify(problem)};`;
				}
				const { endpoints, files } = await readEndpoints(
					project.dir,
					apiPath(),
				);
				for (const file of files) this.addWatchFile(file);
				return `export const endpoints = ${JSON.stringify(endpoints)}, problem = undefined;`;
			}
		},

		writeBundle: {
			order: "post",
			sequential: true,
			async handler({ dir }, bundle) {
				if (this.environment.config.consumer !== "client") return;
				const web = project.functions.find(
					({ slug }) => slug === FRONTEND_FUNCTION,
				);
				if (!web) return;
				await writeFrontendFunction({
					directory: dir ?? join(config.root, config.build.outDir),
					target: web.source,
					hashed: hashedFiles(Object.keys(bundle)),
					singlePage: config.appType === "spa",
				});
			},
		},
	};
}

/** The build gives these files a new name when their content changes. */
const hashedFiles = (fileNames: string[]) =>
	new Set(
		fileNames.filter((name) => /[-.][\w-]{8,}\.\w+(\.map)?$/.test(name)),
	);
