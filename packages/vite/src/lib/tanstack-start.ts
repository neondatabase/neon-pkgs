import { relative } from "node:path";
import type { Plugin, PluginOption, ViteDevServer } from "vite";
import { asksForPage } from "./is-page-request.js";

/** Whether TanStack Start renders the pages. Its build has a server and no `index.html`. */
export const usesStart = (plugins: readonly { name: string }[]): boolean =>
	plugins.some(({ name }) => name.startsWith("tanstack-start-core:"));

/** The same before Vite has resolved the plugins, which can be nested and promises. */
export async function willUseStart(
	options: readonly PluginOption[] = [],
): Promise<boolean> {
	for (const option of options) {
		const plugin = await option;
		if (Array.isArray(plugin) && (await willUseStart(plugin))) return true;
		if (plugin && "name" in plugin && usesStart([plugin])) return true;
	}
	return false;
}

/**
 * Refuses the endpoints of Start in the app's own code. They would be a second API next to the
 * Function `api`, without its sessions, types and tests.
 */
export function refuseStartEndpoints(isStart: () => boolean): Plugin {
	return {
		name: "neon:one-api",
		enforce: "pre",
		transform(code, id) {
			const [path = ""] = id.split("?");
			if (!isStart() || !/\.[cm]?[jt]sx?$/.test(path)) return;
			if (id.startsWith("\0") || path.includes("node_modules")) return;
			const found = findEndpoint(code);
			if (!found) return;
			this.error(
				`${relative(this.environment.config.root, path)} has ${found}, which would be a second API without the session of \`api\`. Add an endpoint to the API of the Function \`api\` instead, and request it with \`call\` from @neon/vite/client. That works in a loader too, also on the server.`,
			);
		},
	};
}

const SERVER_FUNCTION =
	/\bimport\s*\{[^}]*\bcreateServerFn\b[^}]*\}\s*from\s*["']@tanstack\/|\.createServerFn\s*\(/;
const SERVER_ROUTE =
	/\bcreate(?:Root|File)Route\w*\b[\s\S]*?\bserver\s*:\s*\{\s*(?:middleware\s*:[\s\S]*?,\s*)?handlers\s*:/;

function findEndpoint(source: string): string | undefined {
	const code = source.replace(QUOTED_OR_COMMENT, keepQuoted);
	if (SERVER_FUNCTION.test(code)) return "a server function";
	if (SERVER_ROUTE.test(source.replace(QUOTED_OR_COMMENT, '""')))
		return "a server route";
	return undefined;
}

const QUOTED_OR_COMMENT =
	/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const keepQuoted = (_: string, quoted: string | undefined) => quoted ?? "";

/**
 * Start renders a page for every request in development. This answers the ones that the
 * Function `web` does not render after a deploy.
 */
export function refuseMissingPages(server: ViteDevServer): void {
	const { base } = server.config;
	server.middlewares.use((request, response, next) => {
		const [path = ""] = (request.originalUrl ?? "").split(/[?#]/);
		if (request.method !== "GET" && request.method !== "HEAD") {
			response.statusCode = 405;
			response.setHeader("allow", "GET, HEAD");
			response.end();
			return;
		}
		const isPage =
			path === base ||
			asksForPage({
				accept: request.headers.accept,
				destination: request.headers["sec-fetch-dest"]?.toString(),
			});
		if (!isPage) {
			response.statusCode = 404;
			response.setHeader("content-type", "text/plain; charset=utf-8");
			response.end("Not found");
			return;
		}
		// The rule above has decided. Start has one of its own for this header.
		request.headers.accept = "text/html";
		next();
	});
}
