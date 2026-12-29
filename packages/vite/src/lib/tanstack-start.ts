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
			const [, lang] = /\.[cm]?([jt]sx?)$/.exec(path) ?? [];
			if (!isStart() || !lang) return;
			if (id.startsWith("\0") || path.includes("node_modules")) return;
			if (!/createServerFn|\bserver\b/.test(code)) return;
			// Start needs Vite 8, whose parser takes the language. The types are of an older one.
			const program: unknown = Reflect.apply(this.parse, this, [
				code,
				{ lang: lang === "js" ? "jsx" : lang },
			]);
			const found = findEndpoint(program);
			if (!found) return;
			this.error(
				`${relative(this.environment.config.root, path)} has ${found}, which would be a second API without the session of \`api\`. Add an endpoint to the API of the Function \`api\` instead, and request it with \`call\` from @neon/vite/client. That works in a loader too, also on the server.`,
			);
		},
	};
}

function findEndpoint(node: unknown): string | undefined {
	if (Array.isArray(node)) return first(node, findEndpoint);
	if (!isNode(node)) return undefined;
	const names = [node.imported, node.local, node.property].map(nameOf);
	const isNamed =
		node.type === "ImportSpecifier" ||
		node.type === "ExportSpecifier" ||
		node.type === "MemberExpression";
	if (isNamed && names.includes("createServerFn")) return "a server function";
	if (node.type === "CallExpression" && isRouteFactory(node.callee)) {
		if (first(listOf(node.arguments), serverOf)) return "a server route";
	}
	return first(Object.values(node), findEndpoint);
}

/** `createRootRoute`, or what `createFileRoute("/path")` returns. */
const isRouteFactory = (callee: unknown): boolean =>
	isNode(callee) &&
	(callee.type === "CallExpression"
		? isRouteFactory(callee.callee)
		: /^create(File|Root)Route/.test(nameOf(callee) ?? ""));

/** The `server` option of a route, unless it plainly has no handlers. */
function serverOf(options: unknown): unknown {
	const server = propertiesOf(options).find(
		({ key }) => nameOf(key) === "server",
	)?.value;
	const isPlain =
		isNode(server) &&
		server.type === "ObjectExpression" &&
		propertiesOf(server).every(({ key }) => {
			const name = nameOf(key);
			return name !== undefined && name !== "handlers";
		});
	return isPlain ? undefined : server;
}

type Node = Record<string, unknown> & { type: string };

const isNode = (value: unknown): value is Node =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	typeof value.type === "string";

const listOf = (value: unknown): unknown[] =>
	Array.isArray(value) ? value : [];

const propertiesOf = (value: unknown): Node[] =>
	isNode(value) ? listOf(value.properties).filter(isNode) : [];

/** The name of an identifier, or the text of a quoted one. */
const nameOf = (node: unknown): string | undefined => {
	if (!isNode(node)) return undefined;
	const name = node.name ?? node.value;
	return typeof name === "string" ? name : undefined;
};

function first<T>(
	values: unknown[],
	find: (value: unknown) => T,
): T | undefined {
	for (const value of values) {
		const found = find(value);
		if (found) return found;
	}
	return undefined;
}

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
