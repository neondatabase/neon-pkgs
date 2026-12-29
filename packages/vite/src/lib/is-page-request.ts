/**
 * Whether a path without a file gets the page of a single-page app. A missing script, image or
 * other file has to answer 404, because a browser would run or cache the HTML in its place.
 *
 * Browsers name `text/html` when they open a page. Many other clients accept anything instead, as
 * a script in a page does, but only browsers send `Sec-Fetch-Dest`.
 */
export function isPageRequest(
	path: string,
	{
		accept,
		destination,
	}: { accept: string | undefined; destination: string | undefined },
): boolean {
	if (/\.\w+$/.test(path)) return false;
	if (accept?.includes("text/html")) return true;
	return (!accept || accept.includes("*/*")) && destination === undefined;
}
