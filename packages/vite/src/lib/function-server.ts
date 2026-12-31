import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ServerOptions } from "node:https";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ResolvedFunctionConfig } from "@neon/config";
import { bundleAsIs, resolveEsbuildEntry } from "@neon/config-runtime";
import * as esbuild from "esbuild";
import type { Logger } from "vite";
import { type AllowedHosts, createPublicServer } from "./public-server.js";

interface Access {
	allowedHosts: AllowedHosts;
	tls?: ServerOptions;
}

/** The first port `neon dev` tries too. */
const FIRST_PORT = 8787;
/** A browser can resolve `localhost` to either address. */
const LOOPBACK = ["127.0.0.1", "::1"];
const SLOW_START_MS = 10_000;
const PROCESS = fileURLToPath(
	new URL("./function-process.js", import.meta.url),
);

/** Lets bundled CommonJS code call `require`, as it can in the deployed bundle. */
const COMMONJS_BANNER =
	"import{createRequire as ___cr}from'module';import{fileURLToPath as ___f}from'url';import{dirname as ___d}from'path';const require=___cr(import.meta.url);const __filename=___f(import.meta.url);const __dirname=___d(__filename);";

/**
 * Bundles one Function, runs it in a process of its own, and restarts it when its code
 * changes. Vite's process keeps the public ports open and forwards each request, so one that
 * arrives during a restart waits instead of failing. The Function's process has no port.
 */
export class FunctionServer {
	#child: ChildProcess | undefined;
	#build: esbuild.BuildContext | undefined;
	#closed = false;
	#version: string | undefined;
	#onFirstRun = () => {};
	readonly #firstRun = new Promise<void>((resolve) => {
		this.#onFirstRun = resolve;
	});
	/** The socket of the current process, or nothing when it did not start. */
	#socketPath: Promise<string | undefined> = Promise.resolve(undefined);
	#socketDir: string | undefined;
	readonly #listeners: Server[] = [];
	readonly #sockets = new Set<Socket>();
	#outDir = "";
	/** The files of the last bundle that built, or nothing before one did. */
	#inputs: Set<string> | undefined;
	/** Settles when the builds that `changed` asked for have run. */
	#rebuilt: Promise<void> = Promise.resolve();
	#rebuildQueued = false;

	constructor(
		readonly fn: ResolvedFunctionConfig,
		readonly projectDir: string,
		readonly logger: Logger,
	) {}

	/** Listens on `port`, or on `preferred` or the first free one that is not in `reserved`. */
	async open({
		port,
		preferred,
		reserved,
		...access
	}: {
		port?: number;
		preferred?: number;
		reserved: Set<number>;
	} & Access): Promise<number> {
		if (port !== undefined) {
			if (await this.#listen(port, access)) return port;
			throw new Error(
				`Port ${port} of the Function "${this.fn.slug}" is in use. Free it, or change \`dev.port\` in neon.ts.`,
			);
		}
		const tryPort = async (candidate: number) => {
			if (reserved.has(candidate)) return false;
			if (!(await this.#listen(candidate, access))) return false;
			reserved.add(candidate);
			return true;
		};
		if (preferred !== undefined && (await tryPort(preferred)))
			return preferred;
		for (let candidate = FIRST_PORT; candidate <= 65_535; candidate++) {
			if (await tryPort(candidate)) return candidate;
		}
		throw new Error(`No port is free from ${FIRST_PORT} up`);
	}

	async start(variables: NodeJS.ProcessEnv): Promise<void> {
		const { bundler, externalPackages = [], source } = this.fn;
		if (bundler !== "esbuild") {
			await this.#update(
				bundler === "none"
					? await bundleAsIs(this.fn)
					: await bundler(this.fn),
				variables,
			);
			await this.#started();
			return;
		}

		let onFirstBuild = () => {};
		const firstBuild = new Promise<void>((resolve) => {
			onFirstBuild = resolve;
		});
		this.#build = await esbuild.context({
			banner: { js: COMMONJS_BANNER },
			bundle: true,
			entryPoints: [await resolveEsbuildEntry(source)],
			external: externalPackages.map(({ name }) => name),
			format: "esm",
			logLevel: "silent",
			metafile: true,
			outfile: join(this.#outDir, "index.mjs"),
			platform: "node",
			plugins: [
				{
					name: "neon-restart",
					setup: ({ onEnd }) => {
						onEnd(
							async ({ errors, metafile, outputFiles = [] }) => {
								// The last working version keeps running while the code does not build.
								if (errors.length > 0) this.#report(errors);
								else {
									// esbuild names them relative to the working directory.
									this.#inputs = new Set(
										Object.keys(metafile?.inputs ?? {}).map(
											(input) => resolve(input),
										),
									);
									const files = outputFiles.map(
										({ contents, path }) =>
											[basename(path), contents] as const,
									);
									await this.#update(
										Object.fromEntries(files),
										variables,
									);
								}
								onFirstBuild();
							},
						);
					},
				},
			],
			sourcemap: "linked",
			write: false,
		});
		await this.#build.watch();
		await firstBuild;
		await this.#started();
	}

	/**
	 * Builds again when Vite's watcher reports a file of the last bundle. esbuild's own watch
	 * mode checks a few files at a time and can take two seconds to notice an edit, so it is
	 * left for the files that Vite does not watch. Edits during a build start one more.
	 */
	changed(path: string): Promise<void> {
		const build = this.#build;
		if (!build || this.#closed || !this.#inputs?.has(resolve(path))) {
			return this.#rebuilt;
		}
		if (!this.#rebuildQueued) {
			this.#rebuildQueued = true;
			this.#rebuilt = this.#rebuilt.then(async () => {
				// Before the build reads the files, so that an edit during it queues another.
				this.#rebuildQueued = false;
				// The plugin reports a build that fails, and a closed one runs nothing.
				await build.rebuild().catch(() => {});
			});
		}
		return this.#rebuilt;
	}

	/** Waits for the first run, unless the code never finishes loading. */
	async #started(): Promise<void> {
		const timeout = new AbortController();
		const slow = delay(SLOW_START_MS, true, {
			signal: timeout.signal,
		}).catch(() => false);
		if ((await Promise.race([this.#socketPath, slow])) === true) {
			this.#log(
				"error",
				"has not finished loading, so requests to it wait",
			);
		}
		timeout.abort();
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const listener of this.#listeners) listener.close();
		for (const socket of this.#sockets) socket.destroy();
		await this.#build?.dispose();
		await this.#rebuilt;
		// First, because a Function that is still loading has no socket yet.
		await stop(this.#child);
		await this.#socketPath;
		await rm(this.#outDir, { force: true, recursive: true });
		if (this.#socketDir)
			await rm(this.#socketDir, { force: true, recursive: true });
	}

	/** Writes `files` and restarts the process, unless it already runs them. */
	async #update(
		files: Record<string, Uint8Array>,
		variables: NodeJS.ProcessEnv,
	): Promise<void> {
		// A build also runs for an edit that changes nothing, and once more for new files.
		const hash = createHash("sha256");
		for (const [name, contents] of Object.entries(files)) {
			hash.update(name).update(contents);
		}
		const version = hash.digest("hex");
		if (this.#closed || version === this.#version) return;
		this.#version = version;

		await rm(this.#outDir, { force: true, recursive: true });
		for (const [name, contents] of Object.entries(files)) {
			const path = join(this.#outDir, name);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, contents);
		}
		const entry = "index.mjs" in files ? "index.mjs" : "index.js";
		// Before the wait, because the running version may never finish loading.
		void stop(this.#child);
		this.#socketPath = this.#socketPath.then(async () => {
			await stop(this.#child);
			return this.#closed ? undefined : this.#run(entry, variables);
		});
		this.#onFirstRun();
	}

	async #run(
		entry: string,
		variables: NodeJS.ProcessEnv,
	): Promise<string | undefined> {
		const socketPath = await this.#newSocketPath();
		const child = spawn(
			process.execPath,
			[
				"--enable-source-maps",
				PROCESS,
				join(this.#outDir, entry),
				socketPath,
			],
			{ env: variables, stdio: ["ignore", "pipe", "pipe", "ipc"] },
		);
		this.#child = child;
		if (child.stdout) {
			createInterface(child.stdout).on("line", (line) =>
				this.#log("info", line),
			);
		}
		if (child.stderr) {
			createInterface(child.stderr).on("line", (line) =>
				this.#log("error", line),
			);
		}
		child.once("exit", (code) => {
			if (code) this.#log("error", `exited with code ${code}`);
		});
		return Promise.race([
			once(child, "message").then(() => socketPath),
			once(child, "exit").then(() => undefined),
		]);
	}

	/** An edit can replace a process that a request still waits for. */
	async #newestSocketPath(): Promise<string | undefined> {
		await this.#firstRun;
		for (;;) {
			// A request sent just after an edit waits for the build that the edit started.
			const rebuilt = this.#rebuilt;
			await rebuilt;
			const current = this.#socketPath;
			const path = await current;
			if (rebuilt === this.#rebuilt && current === this.#socketPath) {
				return path;
			}
		}
	}

	/** Only this user can open the directory. Windows has named pipes instead of files. */
	async #newSocketPath(): Promise<string> {
		if (process.platform === "win32")
			return `\\\\.\\pipe\\neon-vite-${randomUUID()}`;
		// Not in the project, because the path of a socket can only be about 100 bytes long.
		this.#socketDir ??= await mkdtemp(join(tmpdir(), "neon-"));
		return join(this.#socketDir, randomUUID().slice(0, 8));
	}

	/** Opens `port` on both loopback addresses. Returns false when something else uses it. */
	async #listen(port: number, access: Access): Promise<boolean> {
		// macOS lets this process share a port with a server that listens on every address.
		if (!(await listen(createServer(), port, "::", { release: true }))) {
			return false;
		}
		const opened: Server[] = [];
		for (const host of LOOPBACK) {
			const server = createPublicServer({
				...access,
				target: () => this.#newestSocketPath(),
			});
			server.on("connection", (socket) => {
				this.#sockets.add(socket);
				socket.once("close", () => this.#sockets.delete(socket));
			});
			if (!(await listen(server, port, host))) {
				for (const other of opened) other.close();
				return false;
			}
			opened.push(server);
		}
		this.#listeners.push(...opened);
		// Inside node_modules, an import left out of the bundle resolves from the project. The
		// port tells apart two Vite servers of one project.
		this.#outDir = join(
			this.projectDir,
			"node_modules/.neon-vite",
			`${this.fn.slug}-${port}`,
		);
		return true;
	}

	#report(errors: esbuild.Message[]): void {
		for (const error of esbuild.formatMessagesSync(errors, {
			kind: "error",
		})) {
			this.#log("error", error.trim());
		}
	}

	#log(level: "error" | "info", text: string): void {
		this.logger[level](`[${this.fn.slug}] ${text}`);
	}
}

async function stop(child: ChildProcess | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill();
	const force = setTimeout(() => child.kill("SIGKILL"), 2000);
	await once(child, "exit");
	clearTimeout(force);
}

/** Returns false when the port is in use. */
async function listen(
	server: Server,
	port: number,
	host: string,
	{ release = false } = {},
): Promise<boolean> {
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, resolve);
		});
	} catch (error) {
		const code = error instanceof Error && "code" in error && error.code;
		if (code === "EADDRINUSE") return false;
		// Nothing can be listening on an address family this machine does not have.
		if (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL") return true;
		throw error;
	}
	if (release) await new Promise((resolve) => server.close(resolve));
	return true;
}
