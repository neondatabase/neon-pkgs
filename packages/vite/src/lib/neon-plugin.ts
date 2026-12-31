import { AsyncLocalStorage } from "node:async_hooks";
import { join, resolve } from "node:path";
import type {
	Connect,
	EnvironmentOptions,
	Plugin,
	ResolvedConfig,
	UserConfig,
} from "vite";
import { browserModules } from "./browser-modules.js";
import { type BrowserUrls, buildUrls } from "./build-urls.js";
import { checkServer } from "./check-server.js";
import { removeCopies, restoreCopies, watchCopies } from "./dotenv-copies.js";
import { writeFrontendFunction } from "./frontend-function.js";
import { isPageRequest } from "./is-page-request.js";
import { type DevFunctions, openDevFunctions } from "./open-dev-functions.js";
import {
	assertOwnVariables,
	assertTestEnvironment,
	environmentOf,
	type Files,
	FRONTEND_FUNCTION,
	hasFrontend,
	hasLeftBranch,
	haveChanged,
	loadProject,
	type Project,
	readFiles,
} from "./project.js";
import { allowedHostsOf } from "./public-server.js";
import { readHttps } from "./read-https.js";
import {
	refuseMissingPages,
	refuseStartEndpoints,
	renderAnonymously,
	reportFailedRenders,
	startEntries,
	usesStart,
	willUseStart,
} from "./tanstack-start.js";

export interface NeonOptions {
	/**
	 * Renders the pages of TanStack Start without the cookies of the visitor, also on another host,
	 * and refuses server functions and server routes. With a Function `web`, this is always so.
	 * Default `false`.
	 */
	anonymousPages?: boolean;
	/**
	 * The module that exports the Effect `HttpApi` of the Function `api`, relative to
	 * `neon.ts`. `call` needs it. Default `shared/api.ts`.
	 */
	api?: string;
	/**
	 * The command that prepares a branch and writes its variables, such as `npm run setup`. The
	 * errors about a missing variable name it. Default `neon env pull`.
	 */
	setupCommand?: string;
}

/** What a dev server and the ones that replace it on a restart share. */
interface Session {
	/** Of the server that runs now. The next one takes over their ports. */
	functions: DevFunctions;
	/** What the server that runs now was made from. */
	project: Project;
	/** The files as the last start or restart found them, also when it failed. */
	tried: Files;
	/** Whether the Functions are closed until a restart works. */
	isStopped: boolean;
	restart?: Promise<void>;
}

const restarting = new AsyncLocalStorage<Session>();

/** Of every app with Start in this process. They share the environment that Start fills. */
const openWithStart = new Set<DevFunctions>();

/** Whether the pages of an app other than the one with `own` need what Start copied. */
const areCopiesShared = (own: DevFunctions | undefined) =>
	[...openWithStart].some((functions) => functions !== own);

/**
 * Serves every Function in the closest `neon.ts` on its own localhost port, gives the browser
 * their URLs, and keeps server code out of the browser. When `neon.ts` declares a `web`
 * Function, the build also writes it, to serve the frontend.
 */
export function neon({
	anonymousPages = false,
	api = "shared/api.ts",
	setupCommand,
}: NeonOptions = {}): Plugin[] {
	let noteCopies = () => {};
	let config: ResolvedConfig;
	let project: Project;
	let functionUrls: () => Promise<BrowserUrls>;
	let onOpen: (functions: DevFunctions) => void;
	const isStart = () => usesStart(config.plugins);
	const isAnonymous = () =>
		isStart() && (anonymousPages || hasFrontend(project));
	const hasApi = () => project.functions.some(({ slug }) => slug === "api");
	/** The browser files of a Start app, whose server is built after them. */
	let browserFiles: { directory: string; hashed: Set<string> } | undefined;
	const byEnvironment = new WeakMap<
		object,
		{ functions: DevFunctions; polling?: NodeJS.Timeout }
	>();
	const modules = () =>
		browserModules({
			api: () => ({ name: api, path: resolve(project.dir, api) }),
			functionUrls: () => functionUrls(),
			isApiForwarded: () => !hasFrontend(project),
			projectDir: () => project.dir,
			serverPaths: () => [
				project.configPath,
				...project.functions.map(({ source }) => source),
			],
		});

	/** How to build the server of Start. */
	const serverOptions = async (
		user: UserConfig,
	): Promise<EnvironmentOptions> => {
		const inWeb = hasFrontend(
			await loadProject(resolve(user.root ?? process.cwd()), {
				keepsCopies: areCopiesShared(undefined),
				setupCommand,
			}),
		);
		const sourcemap =
			user.environments?.ssr?.build?.sourcemap ?? user.build?.sourcemap;
		return {
			build: {
				// The warning is about files that browsers load.
				...(inWeb ? { chunkSizeWarningLimit: Infinity } : {}),
				// `checkServer` names the line of an error.
				...(inWeb || anonymousPages
					? { sourcemap: sourcemap ?? "hidden" }
					: {}),
			},
			// With its packages in the build, the server contains their production code.
			// `neon deploy` would add the code of React for development too.
			...(inWeb ? { resolve: { noExternal: true } } : {}),
		};
	};

	const main: Plugin = {
		name: "neon",

		config: async (user, { command }) => ({
			// The client imports virtual modules, which only this plugin can resolve.
			optimizeDeps: { exclude: ["@neon/vite"] },
			ssr: { noExternal: ["@neon/vite"] },
			// Vite builds workers without the plugins of the page.
			worker: { plugins: () => [modules()] },
			...(command === "build" && (await willUseStart(user.plugins))
				? { environments: { ssr: await serverOptions(user) } }
				: {}),
		}),

		async configResolved(resolved) {
			config = resolved;
			// Start has copied them by now, because its plugins run first.
			noteCopies();
			const session = restarting.getStore();
			project = await loadProject(config.root, {
				keepsCopies: areCopiesShared(session?.functions),
				setupCommand,
			});
			if (session) assertOwnVariables(project, session.project);
			// Pages and workers load the module separately.
			let urls: BrowserUrls | undefined;
			functionUrls = async () => {
				urls ??= buildUrls(
					project,
					(message) => config.logger.info(message),
					{ withServer: isStart() },
				);
				return urls;
			};
			if (config.command === "serve" && !config.server.middlewareMode) {
				// A module can load before the ports are open, when the server restarts.
				const opened = new Promise<DevFunctions>((resolve) => {
					onOpen = resolve;
				});
				functionUrls = async () => {
					const { origins, serverOrigins } = await opened;
					return {
						functions: origins,
						apiByOrigin: {},
						...(isStart()
							? { apiOnServer: serverOrigins.api }
							: {}),
					};
				};
			}
		},

		async configureServer(server) {
			// Middleware mode has no origin of its own. Vitest runs Vite this way.
			if (!server.httpServer) {
				if (process.env.VITEST) {
					const { test }: { test?: { env?: NodeJS.Dict<string> } } =
						config;
					assertTestEnvironment(project, {
						...process.env,
						...test?.env,
					});
				}
				return;
			}

			const functions = await openDevFunctions(project, {
				allowedHosts: allowedHostsOf(config.server),
				logger: config.logger,
				previous: restarting.getStore()?.functions,
				tls: await readHttps(config.server.https),
			});
			if (isStart()) openWithStart.add(functions);
			const running = {
				functions,
				project,
				tried: project.files,
				isStopped: false,
			};
			const session: Session = Object.assign(
				restarting.getStore() ?? running,
				running,
			);
			onOpen(functions);
			if (project.usesProcessEnv) {
				const { NEON_BRANCH, NEON_BRANCH_ID } = environmentOf(project);
				config.logger.info(
					`[neon] NEON_ENV_SOURCE is "process", so the Functions use branch ${NEON_BRANCH} (${NEON_BRANCH_ID}) from the environment.`,
				);
			}

			const listen = server.listen.bind(server);
			server.listen = async (...args) => {
				const listening = await listen(...args);
				const urls = listening.resolvedUrls;
				const url = urls?.local[0] ?? urls?.network[0];
				if (url === undefined) throw new Error("Vite reported no URL");
				// After a checkout in the meantime, which the watcher doesn't report.
				if (hasLeftBranch(project)) {
					session.isStopped = true;
					// A restart that is under way goes on with the new branch by itself.
					if (!restarting.getStore()) void server.restart();
					return listening;
				}
				await functions.start(new URL(url).origin);
				return listening;
			};

			const printUrls = server.printUrls.bind(server);
			server.printUrls = () => {
				printUrls();
				for (const [slug, origin] of Object.entries(
					functions.origins,
				)) {
					config.logger.info(`[neon] ${slug} is on ${origin}`);
				}
			};

			const restart = server.restart.bind(server);
			/** The old Functions would still write to the branch that somebody just left. */
			const stopAfterCheckout = async () => {
				if (!hasLeftBranch(session.project)) return;
				session.isStopped = true;
				await session.functions.stop();
			};
			/** Whether a new server took over. Vite keeps this one when the new one fails. */
			const replaceServer = async (forceOptimize?: boolean) => {
				const { config: before } = server;
				await stopAfterCheckout();
				// The pages of another app need them. Then a switch is refused.
				const areShared = areCopiesShared(session.functions);
				const copies = areShared ? {} : removeCopies();
				await restarting.run(session, () => restart(forceOptimize));
				if (server.config !== before) return true;
				if (!areShared) removeCopies(); // Of the server that failed.
				restoreCopies(copies);
				await stopAfterCheckout();
				if (session.isStopped) {
					config.logger.error(
						"[neon] The Functions are stopped, because .neon changed and they use the branch that was linked before. They start again once the error above is fixed.",
					);
				}
				return false;
			};
			const paths = Object.keys(project.files);
			const replaceUntilCurrent = async (forceOptimize?: boolean) => {
				let tried: Files;
				let isReplaced: boolean;
				do {
					session.tried = readFiles(paths);
					tried = {
						...readFiles(config.configFileDependencies),
						...session.tried,
					};
					isReplaced = await replaceServer(forceOptimize);
					// A file can change after the new server read it and before it watches it.
				} while (
					haveChanged(tried) ||
					(isReplaced &&
						(session.isStopped ||
							haveChanged(session.project.files)))
				);
			};
			server.restart = (forceOptimize) => {
				session.restart ??= replaceUntilCurrent(forceOptimize).finally(
					() => {
						session.restart = undefined;
					},
				);
				return session.restart;
			};

			const followFiles = () => {
				if (!haveChanged(session.tried)) return;
				void stopAfterCheckout();
				void server.restart();
			};
			server.watcher.add(paths);
			server.watcher.on("all", (_, path) => {
				if (paths.includes(path)) followFiles();
			});
			// The watcher misses a change while it starts, and one within 50 ms of another.
			const polling =
				config.server.watch === null
					? undefined
					: setInterval(followFiles, 500).unref();
			byEnvironment.set(server.environments.client, {
				functions,
				polling,
			});

			if (config.appType !== "spa" || !hasFrontend(project)) return;
			// Vite adds this after its own fallback to the page.
			return () => {
				server.middlewares.use(refuseMissingFiles(config.base));
			};
		},

		async closeBundle() {
			const running = byEnvironment.get(this.environment);
			if (!running) return;
			const { functions, polling } = running;
			clearInterval(polling);
			openWithStart.delete(functions);
			await functions.close();
		},

		writeBundle: {
			order: "post",
			sequential: true,
			async handler({ dir }, bundle) {
				const web = project.functions.find(
					({ slug }) => slug === FRONTEND_FUNCTION,
				);
				const directory = dir ?? join(config.root, config.build.outDir);
				if (this.environment.config.consumer !== "client") {
					if (!isAnonymous()) {
						const { name } = this.environment;
						if (isStart() && hasApi() && name === "ssr") {
							config.logger.info(
								"[neon] The server that renders the pages gets the session cookie of `api`, so a page that a CDN keeps can show one visitor's data to others. neon({ anonymousPages: true }) removes the cookie first, and refuses server functions.",
							);
						}
						return;
					}
					const chunks = Object.values(bundle).filter(
						(file) => file.type === "chunk",
					);
					await checkServer({
						chunks,
						directory,
						entries: startEntries(config),
						root: config.root,
						warn: (message) => this.warn(message),
					});
					const entry = chunks.find(({ isEntry }) => isEntry);
					if (!web || !browserFiles || !entry) return;
					await writeFrontendFunction({
						...browserFiles,
						server: { directory, entry: entry.fileName },
						singlePage: false,
						target: web.source,
					});
					return;
				}
				if (!web) return;
				const hashed = hashedFiles(Object.keys(bundle));
				if (isStart()) {
					browserFiles = { directory, hashed };
					return;
				}
				await writeFrontendFunction({
					directory,
					target: web.source,
					hashed,
					singlePage: config.appType === "spa",
				});
			},
		},
	};
	const start: Plugin = {
		name: "neon:start",
		config: {
			order: "pre",
			handler: async ({ plugins, root }, { mode }) => {
				if (!(await willUseStart(plugins))) return;
				noteCopies = watchCopies(mode, resolve(root ?? process.cwd()));
			},
		},
		configureServer: {
			// Start, or the plugin of a host, answers every request that reaches it.
			order: "pre",
			handler: (server) => {
				if (!server.httpServer || !isAnonymous()) return;
				server.middlewares.use(reportFailedRenders);
				if (hasFrontend(project)) {
					return () => refuseMissingPages(server);
				}
			},
		},
	};
	const startEndpoints = refuseStartEndpoints(() => ({
		isAnonymous: isAnonymous(),
		hasApi: hasApi(),
	}));
	return [
		main,
		start,
		modules(),
		renderAnonymously(isAnonymous),
		startEndpoints,
	];
}

/** Vite answers more requests with the page than the Function `web` does after a deploy. */
const refuseMissingFiles =
	(base: string): Connect.NextHandleFunction =>
	(request, response, next) => {
		const [path = ""] = (request.originalUrl ?? "").split(/[?#]/);
		const isFallback =
			request.url === "/index.html" &&
			path !== base &&
			path !== `${base}index.html`;
		const destination = request.headers["sec-fetch-dest"];
		if (
			!isFallback ||
			isPageRequest(decodeURIComponent(path), {
				accept: request.headers.accept,
				destination: destination?.toString(),
			})
		) {
			next();
			return;
		}
		response.statusCode = 404;
		response.setHeader("content-type", "text/plain; charset=utf-8");
		// Only the extension keeps the page from somebody who opens this path in a browser.
		response.end(
			request.headers.accept?.includes("text/html")
				? "Not found. This path ends in an extension, so @neon/vite takes it for a missing file, as the deployed Function web does. If it is a page, end the path with a slash."
				: "Not found",
		);
	};

/** The build gives these files a new name when their content changes. */
const hashedFiles = (fileNames: string[]) =>
	new Set(
		fileNames.filter((name) => /[-.][\w-]{8,}\.\w+(\.map)?$/.test(name)),
	);
