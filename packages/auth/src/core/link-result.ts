/**
 * `fetch` for a request to Neon Auth that no browser is behind.
 *
 * With a `callbackURL`, Neon Auth answers the endpoint of an email link with a redirect
 * that sends the browser to the next page. A server has no use for that page, so this
 * returns the result or the error of the link as JSON, with the session cookies.
 */
export async function fetchLinkResult(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : input);
	const isMagicLink = url.pathname.endsWith("/magic-link/verify");
	const callbackURL = url.searchParams.get("callbackURL");
	if (!isMagicLink && callbackURL === null) return fetch(input, init);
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
	if (!location || response.status !== 302) return response;

	// The callback can have an `error` parameter of its own, which Neon Auth keeps or
	// replaces when the link fails.
	const errorsOf = (target: string) =>
		new URL(target, url).searchParams.getAll("error");
	const errors = errorsOf(location);
	const own = isMagicLink || !callbackURL ? [] : errorsOf(callbackURL);
	const code =
		errors.join() === own.join() ? undefined : errors[errors.length - 1];

	const headers = new Headers(response.headers);
	headers.delete("location");
	headers.delete("content-length");
	if (code === undefined) {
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

const MAGIC_LINK_CALLBACKS = [
	"callbackURL",
	"newUserCallbackURL",
	"errorCallbackURL",
];
