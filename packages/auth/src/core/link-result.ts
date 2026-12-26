/**
 * `fetch` for a request to Neon Auth that no browser is behind.
 *
 * With a `callbackURL`, Neon Auth answers the endpoint of an email link with a redirect
 * that sends the browser to the next page. A server has no use for that page, so this
 * returns what the endpoint answers without a `callbackURL`: the result or the error as
 * JSON, with the session cookies.
 */
export async function fetchLinkResult(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : input);
	const isMagicLink = url.pathname.endsWith("/magic-link/verify");
	if (!isMagicLink && !url.searchParams.has("callbackURL")) {
		return fetch(input, init);
	}
	if (isMagicLink) {
		// With a callback, Neon Auth puts a one-time code for the browser into its URL
		// and sets no session cookie.
		for (const name of MAGIC_LINK_CALLBACKS) url.searchParams.delete(name);
	}

	const response = await fetch(
		input instanceof Request ? new Request(url, input) : url,
		{ ...init, redirect: "manual" },
	);
	const location = response.headers.get("location");
	if (!location || response.status < 300 || response.status >= 400) {
		return response;
	}
	await response.body?.cancel();

	const headers = new Headers(response.headers);
	headers.delete("location");
	headers.delete("content-length");
	const { searchParams } = new URL(location, url);
	const code = searchParams.get("error");
	if (code === null) {
		return Response.json({ status: true, user: null }, { headers });
	}
	const words = code.replaceAll("_", " ").toLowerCase();
	const message =
		searchParams.get("error_description") ??
		words.charAt(0).toUpperCase() + words.slice(1);
	return Response.json(
		{ code, message },
		{ status: 401, statusText: "Unauthorized", headers },
	);
}

const MAGIC_LINK_CALLBACKS = [
	"callbackURL",
	"newUserCallbackURL",
	"errorCallbackURL",
];
