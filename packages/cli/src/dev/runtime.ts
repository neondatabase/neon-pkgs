import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { createRuntimeServer } from "@neon-internals/dev-runtime/runtime";

/**
 * How the runtime picks its port:
 *   - `explicit`: bind this exact port and crash on conflict (an explicit choice
 *     — `--port` or an injected `PORT` — that is taken is an error).
 *   - `search`: walk upward from `from` until a free port is found; never crash.
 */
export type PortSelection =
	| { mode: "explicit"; port: number }
	| { mode: "search"; from: number };

export type StartRuntimeOptions = {
	source: string;
	port: PortSelection;
	hostname?: string;
};

const isAddressInUse = (err: unknown): boolean =>
	typeof err === "object" &&
	err !== null &&
	(err as { code?: unknown }).code === "EADDRINUSE";

const DEFAULT_SEARCH_BASE = 8787;
const MAX_SEARCH_STEPS = 100;

const bindPort = async (
	server: Server,
	selection: PortSelection,
	hostname: string | undefined,
): Promise<number> => {
	if (selection.mode === "explicit") {
		return listen(server, selection.port, hostname);
	}
	for (let step = 0; step < MAX_SEARCH_STEPS; step++) {
		try {
			return await listen(server, selection.from + step, hostname);
		} catch (err) {
			if (!isAddressInUse(err)) throw err;
		}
	}
	throw new Error(
		`Could not find a free port in ${selection.from}-${
			selection.from + MAX_SEARCH_STEPS - 1
		}`,
	);
};

const listen = (
	server: Server,
	port: number,
	hostname?: string,
): Promise<number> =>
	new Promise<number>((resolveListen, rejectListen) => {
		const onError = (err: Error): void => {
			server.off("listening", onListening);
			rejectListen(err);
		};
		const onListening = (): void => {
			server.off("error", onError);
			resolveListen((server.address() as AddressInfo).port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, hostname);
	});

/**
 * Start an HTTP server for the (already-bundled) user module. Announces the bound port on
 * stdout as `neon-dev:ready <port>` so the parent can render the URL. Resolves with the
 * bound port.
 */
export const startRuntime = async ({
	source,
	port,
	hostname,
}: StartRuntimeOptions): Promise<number> => {
	const server = await createRuntimeServer({ source, hostname });
	const boundPort = await bindPort(server, port, hostname);
	process.stdout.write(`neon-dev:ready ${boundPort}\n`);
	return boundPort;
};

/**
 * Build a {@link PortSelection} from the environment. Precedence:
 *   1. `NEON_DEV_PORT` -> explicit bind (crash if taken). Set by `neon dev` from an
 *      explicit `--port` / `dev.port`.
 *   2. `PORT`          -> explicit bind. A bare `PORT=3000 neon dev` sets this, so the
 *      runtime binds the port chosen for it.
 *   3. otherwise        -> search upward from `NEON_DEV_PORT_BASE` (or the default base).
 */
export const portSelectionFromEnv = (env: NodeJS.ProcessEnv): PortSelection => {
	const explicit = env.NEON_DEV_PORT;
	if (explicit !== undefined && explicit !== "") {
		return { mode: "explicit", port: parsePort(explicit, "NEON_DEV_PORT") };
	}
	// `neon dev` already chose to search. A PORT here can come from the loaded dotenv
	// files, which are for the app, not for port selection.
	const searchBase = env.NEON_DEV_PORT_BASE;
	if (searchBase !== undefined && searchBase !== "") {
		const from = Number(searchBase);
		return {
			mode: "search",
			from: Number.isInteger(from) ? from : DEFAULT_SEARCH_BASE,
		};
	}
	const injected = env.PORT;
	if (injected !== undefined && injected !== "") {
		return { mode: "explicit", port: parsePort(injected, "PORT") };
	}
	const base = Number(env.NEON_DEV_PORT_BASE ?? DEFAULT_SEARCH_BASE);
	return {
		mode: "search",
		from: Number.isInteger(base) ? base : DEFAULT_SEARCH_BASE,
	};
};

const parsePort = (value: string, varName: string): number => {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`Invalid ${varName}: "${value}"`);
	}
	return port;
};

const isDirectExecution = (): boolean => {
	const entry = process.argv[1];
	if (!entry) return false;
	return import.meta.url === pathToFileURL(entry).href;
};

if (isDirectExecution()) {
	const source = process.env.NEON_DEV_SOURCE ?? process.argv[2];
	if (!source) {
		process.stderr.write("neon-dev runtime: missing source path\n");
		process.exit(1);
	}
	startRuntime({ source, port: portSelectionFromEnv(process.env) }).catch(
		(err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			process.stderr.write(`neon-dev runtime failed to start: ${msg}\n`);
			process.exit(1);
		},
	);
}
