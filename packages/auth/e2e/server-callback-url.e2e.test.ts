import { expect, test } from "vitest";
import { createAuthServer } from "../src/server";
import { authBaseUrl, ORIGIN } from "./helpers";

const server = createAuthServer({
	baseUrl: authBaseUrl(),
	cookieSecret: "0123456789abcdef0123456789abcdef",
	context: () => ({
		getCookies: () => "",
		setCookie: () => {},
		getHeader: () => null,
		getOrigin: () => ORIGIN,
		getFramework: () => "test",
	}),
});

test.each([
	{},
	{ callbackURL: "/dashboard" },
	{ callbackURL: `${ORIGIN}/dashboard` },
])("auth.verifyEmail returns the error of an invalid token with %o", async (callback) => {
	const { data, error } = await server.verifyEmail({
		query: { token: "invalid", ...callback },
	});
	expect(data).toBeNull();
	expect(error).toMatchObject({ code: "bad_jwt", status: 401 });
});
