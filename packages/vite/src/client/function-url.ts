import { apiByOrigin, apiOnServer, functions } from "virtual:neon/functions";

/** The host of the page forwards the requests for `api`, so they go to its own origin. */
const isApiForwarded = functions.api === "/";

/**
 * The URL of a Function in `neon.ts`, without a trailing slash. It is on localhost in
 * development. In a build it is the Function's URL on the Neon branch that the build was for.
 * Browsers send the session cookie of `api` only to the site of the page, so `api` is on the
 * custom domain next to the page when the page is on one, and on the origin of the page when
 * `neon.ts` has no Function `web`.
 *
 * `functionUrl("web")` is the address of the pages, also on another host, such as for a canonical
 * link. A build takes it from `APP_ORIGIN`.
 */
export function functionUrl(slug: string): string {
	const url = knownUrl(slug);
	if (url === undefined) {
		const slugs = Object.keys(functions).join(", ") || "none";
		throw new TypeError(
			slug === "web"
				? "functionUrl: the build has no APP_ORIGIN."
				: `functionUrl: neon.ts has no Function "${slug}" that a page calls. Those are: ${slugs}.`,
		);
	}
	return url;
}

/** Whether a URL is on a Function that takes a token. `api` does not, nor do the pages. */
export function takesToken(url: string): boolean {
	const { origin } = new URL(url);
	return (
		origin !== globalThis.location?.origin &&
		Object.entries(functions).some(
			([slug, known]) =>
				!["api", "web"].includes(slug) &&
				new URL(known).origin === origin,
		)
	);
}

/** The URL, or nothing when `neon.ts` has no such Function. */
export function knownUrl(slug: string): string | undefined {
	if (slug !== "api") return functions[slug];
	const origin = globalThis.location?.origin;
	if (origin === undefined && apiOnServer !== undefined) return apiOnServer;
	return isApiForwarded ? origin : (apiByOrigin[origin] ?? functions.api);
}
