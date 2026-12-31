interface Asked {
	accept: string | undefined;
	destination: string | undefined;
}

/**
 * Whether a path without a file gets the page of a single-page app. A missing script, image or
 * other file has to answer 404, because a browser would run or cache the HTML in its place.
 */
export const isPageRequest = (path: string, asked: Asked): boolean =>
	!/\.\w+$/.test(path) && asksForPage(asked);

/**
 * Browsers name `text/html` when they open a page. Many other clients accept anything instead, as
 * a script in a page does, but only browsers send `Sec-Fetch-Dest`.
 */
export function asksForPage({ accept, destination }: Asked): boolean {
	if (accept?.includes("text/html")) return true;
	return (!accept || accept.includes("*/*")) && destination === undefined;
}

/**
 * The same for an app with a server. A crawler can ask only for XML, and a middleware of the app
 * answers with a sitemap or a feed.
 */
export const asksForRender = (asked: Asked): boolean =>
	asksForPage(asked) ||
	(asked.destination === undefined && !!asked.accept?.includes("xml"));
