import type { ServerResponse } from "node:http";

/** What React leaves for a component that failed on the server. The browser tries again. */
const FAILED = /<!--\$!--><template data-msg="([^"]*)"[^>]*(?:><\/template>)?/;

/**
 * React answers a page with a failed component as if nothing had happened, with the message in an
 * attribute. In development, this answers 500 and shows the message in the HTML. The browser
 * replaces it when the component works there.
 */
export function reportFailedRender(response: ServerResponse): void {
	const { end, write, writeHead } = response;
	let sendHead: ((status?: number) => void) | undefined;
	// The status is only known with the first part of the page.
	let start = Buffer.alloc(0);
	const send = (status?: number) => {
		sendHead?.(status);
		sendHead = undefined;
		return Reflect.apply(write, response, [start]);
	};
	response.writeHead = (status: number, ...rest: unknown[]) => {
		sendHead = (changed = status) =>
			Reflect.apply(writeHead, response, [changed, ...rest]);
		return response;
	};
	response.write = (part: unknown, ...rest: unknown[]) => {
		if (!sendHead || !(part instanceof Uint8Array)) {
			sendHead?.();
			sendHead = undefined;
			return Reflect.apply(write, response, [part, ...rest]);
		}
		start = Buffer.concat([start, part]);
		// With one character for each byte, because a part can end within a character.
		const found = FAILED.exec(start.toString("latin1"));
		if (!found) return send();
		// The stack in the template can go on in the next part.
		if (!found[0].endsWith("</template>")) return true;
		const after = found.index + found[0].length;
		const message = Buffer.from(found[1] ?? "", "latin1").toString();
		start = Buffer.concat([
			start.subarray(0, after),
			Buffer.from(explain(message)),
			start.subarray(after),
		]);
		return send(500);
	};
	response.end = (...rest: unknown[]) => {
		if (start.length > 0 && sendHead) send();
		sendHead?.();
		sendHead = undefined;
		return Reflect.apply(end, response, rest);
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
