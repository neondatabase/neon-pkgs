import { expect, test } from "vitest";
import { handleAuthProxyRequest } from "../src/server";
import { authBaseUrl, ORIGIN } from "./helpers";

test.each([
	["reset-password/invalid", "/reset"],
	["reset-password/invalid", `${ORIGIN}/reset`],
	["verify-email?token=invalid", "/dashboard"],
	["verify-email?token=invalid", `${ORIGIN}/dashboard`],
])("%s redirects the browser to %s", async (link, callbackURL) => {
	const url = new URL(`${ORIGIN}/api/auth/${link}`);
	url.searchParams.set("callbackURL", callbackURL);
	const response = await handleAuthProxyRequest({
		request: new Request(url),
		path: link.split("?")[0],
		baseUrl: authBaseUrl(),
		cookieSecret: "0123456789abcdef0123456789abcdef",
	});
	expect(response.status).toBe(302);
	expect(response.headers.get("location")).toBe(
		`${callbackURL}?error=INVALID_TOKEN`,
	);
});
