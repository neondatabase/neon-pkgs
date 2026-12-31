import type { ServerResponse } from "node:http";

/** What React leaves for a component that failed on the server. The browser tries again. */
const FAILED = /<!--\$!--><template data-msg="([^"]*)"[^>]*><\/template>/;

/**
 * React answers a page with a failed component as if nothing had happened, with the message in an
 * attribute. For a client that reads the HTML, such as `curl`, this answers 500 and shows the
 * message. It sends the page once it is complete, because the failure can be anywhere in it.
 */
export function reportFailedRender(response: ServerResponse): void {
	const { end, write, writeHead } = response;
	const stop = () => Object.assign(response, { end, write, writeHead });
	const parts: Buffer[] = [];
	let sendHead = (failed?: number) => {
		if (failed) response.statusCode = failed;
	};
	const keep = (args: unknown[]) => {
		const [part] = args;
		if (typeof part === "string" || part instanceof Uint8Array) {
			parts.push(Buffer.from(part));
		}
		const sent = args.find((arg) => typeof arg === "function");
		if (sent) queueMicrotask(() => sent());
	};
	response.writeHead = (status: number, ...head: unknown[]) => {
		const type = response.getHeader("content-type");
		if (!JSON.stringify([type, head]).includes("text/html")) {
			stop();
			return Reflect.apply(writeHead, response, [status, ...head]);
		}
		// The text belongs to the first status.
		const headers = head.filter((part) => typeof part !== "string");
		sendHead = (failed) =>
			Reflect.apply(
				writeHead,
				response,
				failed ? [failed, ...headers] : [status, ...head],
			);
		return response;
	};
	response.write = (...args: unknown[]) => {
		keep(args);
		return true;
	};
	response.end = (...args: unknown[]) => {
		keep(args);
		stop();
		const page = Buffer.concat(parts);
		const html = page.toString();
		const [template, message = ""] = FAILED.exec(html) ?? [];
		if (template === undefined) {
			sendHead();
			return response.end(page);
		}
		response.removeHeader("content-length");
		sendHead(500);
		return response.end(
			html.replace(template, () => template + explain(message)),
		);
	};
}

/** `message` is HTML already. */
function explain(message: string): string {
	const [reason = ""] = message.split("\n\n").slice(-1);
	const [, route] =
		/active match from &quot;(\/.*?)&quot;/.exec(message) ?? [];
	const hint = route
		? ` Only a page below the route ${route} has its data, such as a file in routes${route}/.`
		: "";
	return `<p>The server could not render this page: ${reason}.${hint}</p>`;
}
