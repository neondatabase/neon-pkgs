import { afterAll, beforeAll, expect, test } from "vitest";
import { cookieApi, tokenApi } from "../src/effect/test-api";
import {
	authBaseUrl,
	jwksUrl,
	ORIGIN,
	TEST_PASSWORD,
	uniqueEmail,
} from "./helpers";

const config = {
	NEON_AUTH_BASE_URL: authBaseUrl(),
	NEON_AUTH_JWKS_URL: jwksUrl(),
	NEON_AUTH_COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
};
const owner = cookieApi(config, { origins: [ORIGIN] });
const other = tokenApi(config);
afterAll(() => Promise.all([owner.dispose(), other.dispose()]));

const post = (
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
) =>
	owner.handler(
		new Request(`http://localhost:8787${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: ORIGIN,
				...headers,
			},
			body: JSON.stringify(body),
		}),
	);
const get = (path: string, headers: Record<string, string> = {}) =>
	owner.handler(new Request(`http://localhost:8787${path}`, { headers }));
const cookies = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
const withToken = (
	token: string,
	headers: Record<string, string> = {},
	path = "/me",
) =>
	other.handler(
		new Request(`http://localhost:8788${path}`, {
			headers: { authorization: `Bearer ${token}`, ...headers },
		}),
	);

const email = uniqueEmail("effect");
let session: string;
let sessionToken: string;
let userId: string;

beforeAll(async () => {
	const response = await post("/api/auth/sign-up/email", {
		email,
		name: "Ana",
		password: TEST_PASSWORD,
	});
	expect(response.status).toBe(200);
	const setCookie = response.headers.getSetCookie();
	expect(setCookie.length).toBeGreaterThan(0);
	for (const cookie of setCookie) {
		expect(cookie).toMatch(/; HttpOnly/);
		expect(cookie).toMatch(/; Secure/);
		expect(cookie).toMatch(/; SameSite=Lax/);
		expect(cookie).not.toMatch(/Domain=/);
	}
	session = cookies(response);
	const token = session
		.split("; ")
		.find((cookie) => cookie.includes("session_token"));
	if (!token) throw new Error("Sign-up set no session token");
	sessionToken = token;
	userId = (await response.json()).user.id;
});

test("the session cookie identifies the user on a read and a write", async () => {
	const read = await get("/me", { cookie: session });
	expect([read.status, await read.json()]).toEqual([200, email]);
	expect((await post("/me", {}, { cookie: session })).status).toBe(200);
	// Nobody has confirmed the address of this sign-up.
	const verified = await get("/me/verified", { cookie: session });
	expect(await verified.json()).toEqual({ value: false });
});

test("a session without its cached copy gets one from the response", async () => {
	const read = await get("/me", { cookie: sessionToken });
	expect(read.status).toBe(200);
	const cached = cookies(read);
	expect(cached).toContain("session_data=");
	const again = await get("/me", { cookie: `${sessionToken}; ${cached}` });
	expect([again.status, again.headers.getSetCookie()]).toEqual([200, []]);
});

test("a request made for another user is refused", async () => {
	const expecting = (id: string) =>
		get("/me", { cookie: session, "x-expected-user-id": id });
	expect((await expecting(userId)).status).toBe(200);
	const refused = await expecting("someone-else");
	expect([refused.status, await refused.json()]).toEqual([
		412,
		{ _tag: "WrongUser" },
	]);
});

test("the issued token identifies the user in an API without the cookie", async () => {
	expect((await get("/api/auth/token")).status).toBe(401);
	const issued = await get("/api/auth/token", { cookie: session });
	expect(issued.headers.get("cache-control")).toBe("no-store");
	const { token } = await issued.json();
	const read = await withToken(token);
	expect([read.status, await read.json()]).toEqual([200, email]);
	const verified = await withToken(token, {}, "/me/verified");
	expect(await verified.json()).toEqual({ value: false });

	const [header, payload, signature] = token.split(".");
	const claims = JSON.parse(Buffer.from(payload, "base64url").toString());

	const expecting = (id: string) =>
		withToken(token, { "x-expected-user-id": id });
	expect((await expecting(userId)).status).toBe(200);
	const refused = await expecting("someone-else");
	expect([refused.status, await refused.json()]).toEqual([
		412,
		{ _tag: "WrongUser" },
	]);

	const forged = Buffer.from(
		JSON.stringify({ ...claims, sub: "someone-else" }),
	).toString("base64url");
	const response = await withToken(`${header}.${forged}.${signature}`);
	expect(response.status).toBe(401);
});

test("an anonymous token is not a user", async () => {
	const response = await fetch(`${authBaseUrl()}/token/anonymous`, {
		headers: { origin: ORIGIN },
	});
	const { token } = await response.json();
	expect(token).toBeTypeOf("string");
	expect((await withToken(token)).status).toBe(401);
});

test("signing out ends the session", async () => {
	const signOut = await post("/api/auth/sign-out", {}, { cookie: session });
	expect(signOut.status).toBe(200);
	expect((await get("/me", { cookie: sessionToken })).status).toBe(401);
});

test("the Auth routes return a redirect to the browser", async () => {
	const response = await get(
		"/api/auth/reset-password/invalid?callbackURL=/reset",
	);
	expect([response.status, response.headers.get("location")]).toEqual([
		302,
		"/reset?error=INVALID_TOKEN",
	]);
});
