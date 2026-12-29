import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";
import type { ViteDevServer } from "vite";

/** What Start logs when React gives up on a component. */
const LOGGED = /^Error in renderTo\w+:$/;

const rendering = new AsyncLocalStorage<{ error?: unknown }>();

/**
 * React answers a page with a failed component as if nothing had happened, and Start only logs
 * the error. In development, this returns a function that makes such a page answer 500, with the
 * reason in a comment at its end. The browser still shows the page when it works there.
 */
export function reportFailedRenders(
	server: ViteDevServer,
): (response: ServerResponse, next: () => void) => void {
	const log = console.error;
	const listen = (...args: unknown[]) => {
		const page = rendering.getStore();
		if (page && LOGGED.test(String(args[0]))) page.error ??= args[1];
		log(...args);
	};
	console.error = listen;
	server.httpServer?.once("close", () => {
		if (console.error === listen) console.error = log;
	});

	return (response, next) => {
		const page: { error?: unknown } = {};
		const { end, writeHead } = response;
		let hasLength = false;
		response.writeHead = (status: number, ...rest: unknown[]) => {
			hasLength = /content-length/i.test(JSON.stringify(rest));
			const isFailed = page.error !== undefined && status === 200;
			return Reflect.apply(writeHead, response, [
				isFailed ? 500 : status,
				...rest,
			]);
		};
		response.end = (...rest: unknown[]) => {
			if (
				page.error !== undefined &&
				response.headersSent &&
				!hasLength
			) {
				response.write(explain(page.error));
			}
			return Reflect.apply(end, response, rest);
		};
		rendering.run(page, next);
	};
}

function explain(error: unknown): string {
	const reason = error instanceof Error ? error.message : String(error);
	const [, route] = /active match from "(\/.*?)"/.exec(reason) ?? [];
	const hint = route
		? ` Only a page below the route ${route} has its data, such as a file in routes${route}/.`
		: "";
	const text = `The server could not render this page: ${reason}.${hint}`;
	return `\n<!-- ${text.replace(/--|>/g, " ")} -->\n`;
}
