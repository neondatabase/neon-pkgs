import { relative } from "node:path";
import type {
	Connect,
	Plugin,
	PluginOption,
	ResolvedConfig,
	ViteDevServer,
} from "vite";
import { asksForPage } from "./is-page-request.js";
import { reportFailedRender } from "./report-failed-render.js";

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

/** The files that Start loads for every page: the router of the app and `start.ts`. */
export const startEntries = ({ resolve }: ResolvedConfig): string[] =>
	resolve.alias
		.filter(({ find }) =>
			["#tanstack-router-entry", "#tanstack-start-entry"].includes(
				String(find),
			),
		)
		.map(({ replacement }) => replacement);

/**
 * Renders every page as if nobody were signed in. The server can get the session cookie when it
 * shares an origin with `api`, on another host or behind a proxy, and in development through
 * `localhost`. A host may keep the HTML for everybody, so a page must not depend on who asks.
 */
export function renderAnonymously(isAnonymous: () => boolean): Plugin {
	let entry = "";
	const original = () => `${entry}?neon-original`;
	return {
		name: "neon:start-anonymous",
		enforce: "pre",
		configResolved({ resolve }) {
			entry =
				resolve.alias.find(
					({ find }) =>
						find === "virtual:tanstack-start-server-entry",
				)?.replacement ?? "";
		},
		load(id) {
			if (id !== entry || !isAnonymous()) return;
			// It keeps the ID of the entry, because hosts find the built file by its name.
			const path = JSON.stringify(original());
			return `import server from ${path};
export * from ${path};

export default {
	...server,
	fetch({ body, headers, method, signal, url }, ...rest) {
		const anonymous = new Headers(headers);
		for (const name of ["authorization", "cookie"]) anonymous.delete(name);
		const request = new Request(url, { body, duplex: "half", headers: anonymous, method, signal });
		return server.fetch(request, ...rest);
	},
};
`;
		},
		generateBundle(_, bundle) {
			if (this.environment.name !== "ssr" || !isAnonymous()) return;
			const isUsed = Object.values(bundle).some(
				(file) =>
					file.type === "chunk" &&
					file.moduleIds.includes(original()),
			);
			if (isUsed) return;
			this.error(
				"The server of this build does not start with the server entry of TanStack Start, so its pages could contain the session of a visitor. Remove `input` from the options of the environment `ssr`, and put your own code into `server.ts` next to the router.",
			);
		},
	};
}

/** Whether the pages render without the session, and whether a Function `api` has it. */
interface Pages {
	isAnonymous: boolean;
	hasApi: boolean;
}

/**
 * Refuses the endpoints of Start in the app's own code when their server never gets the session.
 * Options that a route imports from another file are not checked.
 */
export function refuseStartEndpoints(pages: () => Pages): Plugin {
	return {
		name: "neon:start-endpoints",
		enforce: "pre",
		transform: {
			filter: { code: MENTIONS_ENDPOINT },
			handler(code, id) {
				const [path = ""] = id.split("?");
				const [, lang] = /\.[cm]?([jt]sx?)$/.exec(path) ?? [];
				if (!lang || !pages().isAnonymous) return;
				if (id.startsWith("\0") || path.includes("node_modules"))
					return;
				if (!MENTIONS_ENDPOINT.test(code)) return;
				// Start needs Vite 8, whose parser takes the language. The types are of an older one.
				const program: unknown = Reflect.apply(this.parse, this, [
					code,
					{ lang: lang === "js" ? "jsx" : lang },
				]);
				const found = findEndpoint(program);
				if (!found) return;
				const api = pages().hasApi
					? "Add an endpoint to `api`"
					: "Declare a Function `api` in neon.ts, add an endpoint to it";
				this.error(
					`${relative(this.environment.config.root, path)} has ${found}, which can't know who asks, because only the Function \`api\` gets the session. ${api} and request it with \`call\` from @neon/vite/client, which also works in a loader.`,
				);
			},
		},
	};
}

const MENTIONS_ENDPOINT = /createServerFn|\bserver\b/;

function findEndpoint(program: unknown): string | undefined {
	const names = new Set<string>();
	/** What each name can stand for, in every scope of the file. */
	const values = new Map<string, unknown[]>();
	const servers: unknown[] = [];
	const record = (target: unknown, value: unknown) =>
		walk(target, (node) => {
			if (node.type !== "Identifier") return;
			const name = nameOf(node);
			values.set(name, [...(values.get(name) ?? []), value]);
		});
	walk(program, (node) => {
		if (node.type === "Identifier") names.add(nameOf(node));
		if (node.type === "VariableDeclarator") record(node.id, node.init);
		if (node.type === "FunctionDeclaration") record(node.id, node.body);
		if (node.type === "AssignmentExpression") {
			const { left, right } = node;
			// `server.handlers = …` sets the option like a property does.
			const key = isNode(left) ? left.property : undefined;
			record(left, key ? { type: "Property", key, value: right } : right);
		}
		if (node.type === "Property" && nameOf(node.key) === "server") {
			servers.push(node.value);
		}
	});
	if (names.has("createServerFn")) return "a server function";
	const isRoute = [...names].some((name) =>
		/^create(File|Root)Route/.test(name),
	);
	const hasHandlers = (value: unknown): boolean => {
		let found = false;
		walk(value, (node) => {
			if (node.type === "Property" && nameOf(node.key) === "handlers") {
				found = true;
			}
			if (node.type !== "Identifier") return;
			const known = values.get(nameOf(node)) ?? [];
			// Without the entry, a name that stands for itself ends here.
			values.delete(nameOf(node));
			if (known.some(hasHandlers)) found = true;
		});
		return found;
	};
	return isRoute && servers.some(hasHandlers) ? "a server route" : undefined;
}

type Node = Record<string, unknown> & { type: string };

function walk(value: unknown, visit: (node: Node) => void): void {
	if (typeof value !== "object" || value === null) return;
	if (isNode(value)) visit(value);
	for (const child of Object.values(value)) walk(child, visit);
}

const isNode = (value: unknown): value is Node =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	typeof value.type === "string";

/** The name of an identifier, or the text of a quoted one. */
function nameOf(node: unknown): string {
	if (typeof node !== "object" || node === null) return "";
	if ("name" in node) return String(node.name);
	return "value" in node ? String(node.value) : "";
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
		const destination = request.headers["sec-fetch-dest"]?.toString();
		const isPage =
			path === base ||
			asksForPage({ accept: request.headers.accept, destination });
		if (!isPage) {
			response.statusCode = 404;
			response.setHeader("content-type", "text/plain; charset=utf-8");
			response.end("Not found");
			return;
		}
		// The rule above has decided. Start has one of its own for this header.
		request.headers.accept = "text/html";
		const { rawHeaders } = request;
		for (let i = 0; i < rawHeaders.length; i += 2) {
			if (/^accept$/i.test(rawHeaders[i] ?? "")) {
				rawHeaders[i + 1] = "text/html";
			}
		}
		next();
	});
}

/** A browser shows the error of a component itself, and gets the page as it streams. */
export const reportFailedRenders: Connect.NextHandleFunction = (
	{ headers },
	response,
	next,
) => {
	if (headers["sec-fetch-dest"] === undefined) reportFailedRender(response);
	next();
};
