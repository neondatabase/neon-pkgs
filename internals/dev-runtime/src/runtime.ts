import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getRequestListener } from "@hono/node-server";

import {
	createUpgradeListener,
	installWebSocketBridge,
	type UpgradeHandler,
} from "./websocket.js";

/**
 * A WHATWG fetch-style handler: takes a Request, returns a Response. The single
 * shape the local dev server and the deployed Neon Functions runtime both speak.
 */
export type FetchHandler = (req: Request) => Response | Promise<Response>;

type UserModule = Record<string, unknown>;

const isFunction = (value: unknown): value is FetchHandler =>
	typeof value === "function";

const hasFetchMethod = (
	value: unknown,
): value is { fetch: (req: Request) => Response | Promise<Response> } =>
	typeof value === "object" &&
	value !== null &&
	"fetch" in value &&
	typeof (value as { fetch: unknown }).fetch === "function";

/**
 * Resolve the user's exported handler to a single fetch callback.
 *
 * Resolution order (first match wins):
 *   1. `export default { fetch }`      — Workers / Neon Functions style
 *   2. `export default function (req)` — bare (async) default function
 */
export const resolveFetchHandler = (mod: UserModule): FetchHandler => {
	const defaultExport = mod.default;

	if (hasFetchMethod(defaultExport)) {
		const target = defaultExport;
		return (req) => target.fetch(req);
	}

	if (isFunction(defaultExport)) {
		return defaultExport;
	}

	throw new Error(
		"No request handler found in the source module. Export one of:\n" +
			"  const handler = { fetch(req) { /* ... */ } }; export default handler;\n" +
			"  export default function handler(req) { /* ... */ }",
	);
};

const hasUpgradeMethod = (
	value: unknown,
): value is { upgrade: UpgradeHandler } =>
	typeof value === "object" &&
	value !== null &&
	"upgrade" in value &&
	typeof (value as { upgrade: unknown }).upgrade === "function";

/**
 * Resolve the user's optional WebSocket entrypoint: a named `export function upgrade`,
 * or an `upgrade` method on the default export. `undefined` when the module has
 * neither, which is the common case — a function without one either uses
 * `upgradeWebSocket()` inside `fetch` or serves no WebSockets at all.
 *
 * Resolution order matches the deployed runtime exactly (named export first, then the
 * default-export method), so a module that resolves one way locally cannot resolve the
 * other way once deployed.
 */
export const resolveUpgradeHandler = (
	mod: UserModule,
): UpgradeHandler | undefined => {
	if (typeof mod.upgrade === "function") return mod.upgrade as UpgradeHandler;
	const defaultExport = mod.default;
	if (hasUpgradeMethod(defaultExport)) {
		const target = defaultExport;
		return (req, socket, head) => target.upgrade(req, socket, head);
	}
	return undefined;
};

/**
 * Wrap a fetch handler so user errors become a 500 response (with the message
 * in the body during dev) instead of crashing the child process.
 */
export const withErrorBoundary = (handler: FetchHandler): FetchHandler => {
	return async (req) => {
		try {
			return await handler(req);
		} catch (err) {
			const message =
				err instanceof Error ? (err.stack ?? err.message) : String(err);
			process.stderr.write(
				`Request handler threw an error:\n${message}\n`,
			);
			return new Response(`Internal Server Error\n\n${message}`, {
				status: 500,
				headers: { "content-type": "text/plain; charset=utf-8" },
			});
		}
	};
};

/**
 * Load the (already-bundled) user module, build the listener, and return an HTTP server
 * that is not listening yet.
 */
export const createRuntimeServer = async ({
	source,
	hostname,
}: {
	source: string;
	hostname?: string;
}): Promise<Server> => {
	const absoluteSource = resolve(process.cwd(), source);
	const mod = (await import(
		pathToFileURL(absoluteSource).href
	)) as UserModule;
	const fetchHandler = resolveFetchHandler(mod);
	const handler = withErrorBoundary(fetchHandler);

	// Publish the bridge `upgradeWebSocket()` reads before the user module can serve a
	// request, so the helper resolves locally exactly as it does when deployed.
	installWebSocketBridge();

	const listener = getRequestListener(handler, { hostname });
	const server = createServer((incoming, outgoing) => {
		void listener(incoming, outgoing);
	});

	// Node emits 'upgrade' rather than 'request' for a WebSocket handshake. Without
	// this listener Node hands the handshake to the ordinary request handler, which
	// answers 200 on a connection the client expects to be a 101 — so a function's
	// WebSocket code silently never ran under `neon dev`.
	//
	// The upgrade path takes the RAW handler, not the error-boundary-wrapped one. The
	// boundary turns a throw into a 500 Response, which on this path is
	// indistinguishable from a handler that deliberately declined the upgrade — so a
	// crashing handler would answer 501 ("no WebSocket support") instead of surfacing
	// the error. The upgrade listener has its own equivalent boundary, and reports a
	// throw as the 502 the deployed runtime returns.
	server.on(
		"upgrade",
		createUpgradeListener({
			fetch: fetchHandler,
			upgrade: resolveUpgradeHandler(mod),
		}),
	);

	return server;
};
