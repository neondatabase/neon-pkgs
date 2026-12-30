/**
 * What the build puts around the server of TanStack Start. The app never imports it, and the
 * module that does has its path.
 */

interface StartServer {
	fetch: (
		request: Request,
		...rest: unknown[]
	) => Response | Promise<Response>;
}

/** What React writes for a component that failed on the server, at once or after a wait. */
const FAILED = /<!--\$!-->|\$RX\(/;
/** The headers for a CDN alone, such as `Vercel-CDN-Cache-Control`. */
const FOR_CDN = /cdn-cache-control$|^surrogate-control$/;

/** Renders every page as if nobody were signed in, and lets only a whole page be kept. */
export const renderAnonymously = <Server extends StartServer>(
	server: Server,
): Server => ({
	...server,
	async fetch({ body, headers, method, signal, url }, ...rest) {
		const anonymous = new Headers(headers);
		anonymous.delete("authorization");
		anonymous.delete("cookie");
		const init = { body, headers: anonymous, method, signal };
		const request = new Request(
			url,
			Object.assign(init, { duplex: "half" }),
		);
		return keepOnlyWhole(await server.fetch(request, ...rest));
	},
});

/**
 * An error has the cache header of its route, and so has a page with a hole where a component
 * failed. React answers that one with 200 and sends the headers first, so a page that may be
 * kept is read to its end before it is sent.
 */
async function keepOnlyWhole(page: Response): Promise<Response> {
	const names = [...page.headers.keys()].filter((name) => FOR_CDN.test(name));
	const rule = page.headers.get("cache-control") ?? "no-store";
	const isKept = names.length > 0 || !rule.includes("no-store");
	if (isKept && page.status < 400) {
		const type = page.headers.get("content-type");
		if (!type?.startsWith("text/html")) return page;
		const html = await page.text();
		if (!FAILED.test(html)) return new Response(html || null, page);
		page = new Response(html, page);
	}
	const answer = new Response(page.body, page);
	for (const name of names) answer.headers.delete(name);
	answer.headers.set("cache-control", "no-store");
	return answer;
}
