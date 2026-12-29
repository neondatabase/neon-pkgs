/**
 * `fetch` for a request to Neon Auth that no browser page is behind.
 *
 * It never follows a redirect: the target is meant for a browser, and a server must not
 * request it. With a `callbackURL`, Neon Auth answers the endpoint of an email link with a
 * redirect that sends the browser to the next page, so for those links this returns the
 * result or the error of the link as JSON, with the session cookies. Any other redirect is
 * returned as it is.
 */
export async function fetchLinkResult(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const href = input instanceof Request ? input.url : input;
	// A server cannot request a relative URL; leave that error to `fetch`.
	if (!URL.canParse(href))
		return fetch(input, { ...init, redirect: "manual" });
	const url = new URL(href);
	const { searchParams } = url;
	const isMagicLink = url.pathname.endsWith("/magic-link/verify");
	const callbackURL = searchParams.get("callbackURL");
	if (isMagicLink) {
		// With a callback, Neon Auth puts a one-time code for the browser into its URL
		// and sets no session cookie.
		for (const name of MAGIC_LINK_CALLBACKS) searchParams.delete(name);
	} else if (callbackURL === null) {
		return fetch(input, { ...init, redirect: "manual" });
	} else {
		searchParams.set("callbackURL", withoutError(callbackURL));
	}

	const response = await fetch(
		input instanceof Request ? new Request(url, input) : url,
		{ ...init, redirect: "manual" },
	);
	const location = response.headers.get("location");
	if (!location || response.status < 300 || response.status >= 400) {
		return response;
	}

	const code = new URL(location, url).searchParams.get("error");
	const headers = new Headers(response.headers);
	headers.delete("location");
	headers.delete("content-length");
	if (code === null) {
		const isVerifyEmail = url.pathname.endsWith("/verify-email");
		return Response.json(
			isVerifyEmail ? { status: true, user: null } : null,
			{ headers },
		);
	}
	const words = code.replaceAll("_", " ").toLowerCase();
	return Response.json(
		{ code, message: words.charAt(0).toUpperCase() + words.slice(1) },
		{ status: 401, statusText: "Unauthorized", headers },
	);
}

/** An `error` that the callback already has would look like an error of the link. */
function withoutError(callbackURL: string) {
	const url = URL.canParse(callbackURL, PLACEHOLDER)
		? new URL(callbackURL, PLACEHOLDER)
		: undefined;
	if (!url?.searchParams.has("error")) return callbackURL;
	url.searchParams.delete("error");
	return url.origin === PLACEHOLDER
		? url.href.slice(PLACEHOLDER.length)
		: url.href;
}

const PLACEHOLDER = "http://app.invalid";

const MAGIC_LINK_CALLBACKS = [
	"callbackURL",
	"newUserCallbackURL",
	"errorCallbackURL",
];
