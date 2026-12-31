/**
 * Neon Auth with `allow_localhost` answers a link that has a `callbackURL` on localhost
 * with a redirect there. Every server-side request to Neon Auth must hand that redirect
 * back to its caller and never request the localhost URL from the app server.
 */
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import { NEON_AUTH_SESSION_VERIFIER_PARAM_NAME } from "@/core/constants";
import { createAuthClient } from "@/neon-auth";
import { authApiHandler } from "@/next/server/handler";
import { createAuthServer } from "./client-factory";
import {
	NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME,
	NEON_AUTH_SESSION_COOKIE_NAME,
} from "./constants";
import { processAuthMiddleware } from "./middleware";
import { exchangeOAuthToken } from "./middleware/oauth";
import { handleAuthProxyRequest } from "./proxy";
import { fetchSessionWithCookie } from "./session/operations";

const APP = "https://app.example.com";
const SECRET = "test-secret-at-least-32-characters-long!";

async function listen(listener: RequestListener) {
	const server = createServer(listener);
	onTestFinished(() => void server.close());
	// No host: listen on all addresses, so `localhost` reaches it over IPv4 and IPv6.
	await once(server.listen(0), "listening");
	const address = server.address();
	if (typeof address !== "object" || !address) throw new Error("No port");
	return address.port;
}

let internalHits: string[];
let authHits: string[];
let internalUrl: string;
let baseUrl: string;

beforeEach(async () => {
	internalHits = [];
	const internalPort = await listen((request, response) => {
		internalHits.push(request.url ?? "");
		response
			.writeHead(200, { "content-type": "text/plain" })
			.end("internal secret");
	});
	internalUrl = `http://localhost:${internalPort}/internal/admin?x=1`;
	authHits = [];
	const authPort = await listen((request, response) => {
		authHits.push(new URL(request.url ?? "", "http://neon.auth").pathname);
		response.writeHead(302, { location: internalUrl }).end();
	});
	baseUrl = `http://127.0.0.1:${authPort}/neondb/auth`;
});

const link = (path = "verify-email") => {
	const url = new URL(`${APP}/api/auth/${path}`);
	url.searchParams.set("token", "a");
	url.searchParams.set("callbackURL", internalUrl);
	return url;
};

test("the localhost service is reachable, so a followed redirect would hit it", async () => {
	const response = await fetch(internalUrl);
	expect(await response.text()).toBe("internal secret");
	expect(internalHits).toEqual(["/internal/admin?x=1"]);
});

describe("returns the redirect to the browser", () => {
	test("handleAuthProxyRequest", async () => {
		const response = await handleAuthProxyRequest({
			request: new Request(link()),
			path: "verify-email",
			baseUrl,
			cookieSecret: SECRET,
		});
		expect([response.status, response.headers.get("location")]).toEqual([
			302,
			internalUrl,
		]);
		expect(await response.text()).not.toContain("internal secret");
		expect(authHits).toEqual(["/neondb/auth/verify-email"]);
		expect(internalHits).toEqual([]);
	});

	test("the Next.js handler", async () => {
		const { GET } = authApiHandler({
			baseUrl,
			cookies: { secret: SECRET },
		});
		const response = await GET(new Request(link()), {
			params: Promise.resolve({ path: ["verify-email"] }),
		});
		expect([response.status, response.headers.get("location")]).toEqual([
			302,
			internalUrl,
		]);
		expect(await response.text()).not.toContain("internal secret");
		expect(authHits).toEqual(["/neondb/auth/verify-email"]);
		expect(internalHits).toEqual([]);
	});
});

describe("does not follow the redirect", () => {
	test("in the middleware session lookup", async () => {
		const request = new Request(link("../../dashboard"), {
			headers: { cookie: `${NEON_AUTH_SESSION_COOKIE_NAME}=token` },
		});
		const result = await processAuthMiddleware({
			request,
			pathname: "/dashboard",
			skipRoutes: [],
			loginUrl: "/sign-in",
			baseUrl,
			cookieSecret: SECRET,
		});
		expect(result.action).toBe("redirect_login");
		// The session cache looks the session up first, then the proxy does.
		expect(authHits).toEqual([
			"/neondb/auth/get-session",
			"/neondb/auth/get-session",
		]);
		expect(internalHits).toEqual([]);
	});

	test("in the OAuth verifier exchange", async () => {
		const url = link("../../dashboard");
		url.searchParams.set(NEON_AUTH_SESSION_VERIFIER_PARAM_NAME, "verifier");
		const request = new Request(url, {
			headers: {
				cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=challenge`,
			},
		});
		expect(await exchangeOAuthToken(request, baseUrl, SECRET)).toBeNull();
		expect(authHits).toEqual(["/neondb/auth/get-session"]);
		expect(internalHits).toEqual([]);
	});

	test("in the session lookup of the session cache", async () => {
		await expect(
			fetchSessionWithCookie(
				`${NEON_AUTH_SESSION_COOKIE_NAME}=token`,
				baseUrl,
			),
		).rejects.toThrow(/302/);
		expect(authHits).toEqual(["/neondb/auth/get-session"]);
		expect(internalHits).toEqual([]);
	});

	const server = () =>
		createAuthServer({
			baseUrl,
			cookieSecret: SECRET,
			context: () => ({
				getCookies: () => "",
				setCookie: () => {},
				getHeader: () => null,
				getOrigin: () => APP,
				getFramework: () => "test",
			}),
		});

	test("in auth.verifyEmail of a server function", async () => {
		const { error } = await server().verifyEmail({
			query: { token: "a", callbackURL: internalUrl },
		});
		expect(error).toBeNull();
		expect(authHits).toEqual(["/neondb/auth/verify-email"]);
		expect(internalHits).toEqual([]);
	});

	test("in auth.magicLink.verify of a server function", async () => {
		const { error } = await server().magicLink.verify({
			query: { token: "a", callbackURL: internalUrl },
		});
		expect(error).toBeNull();
		expect(authHits).toEqual(["/neondb/auth/magic-link/verify"]);
		expect(internalHits).toEqual([]);
	});

	test("in a server function without a callbackURL", async () => {
		const { data, error } = await server().listAccounts();
		expect(data).toBeNull();
		expect(error).toMatchObject({ status: 302 });
		expect(authHits).toEqual(["/neondb/auth/list-accounts"]);
		expect(internalHits).toEqual([]);
	});

	test("in a client in Node.js without a callbackURL", async () => {
		await expect(
			createAuthClient(baseUrl).$fetch("/list-accounts", {
				headers: { origin: APP },
			}),
		).rejects.toMatchObject({ status: 302 });
		expect(authHits).toEqual(["/neondb/auth/list-accounts"]);
		expect(internalHits).toEqual([]);
	});

	test("in a client that runs in Node.js", async () => {
		const { data } = await createAuthClient(baseUrl).verifyEmail(
			{ query: { token: "a", callbackURL: internalUrl } },
			{ headers: { origin: APP } },
		);
		expect(data).toEqual({ status: true, user: null });
		expect(authHits).toEqual(["/neondb/auth/verify-email"]);
		expect(internalHits).toEqual([]);
	});
});

test.each([
	301, 303, 307, 308,
])("a server function returns the result of a link that Neon Auth answers with %i", async (status) => {
	const port = await listen((_, response) => {
		response
			.writeHead(status, {
				location: `${internalUrl}&error=INVALID_TOKEN`,
			})
			.end();
	});
	const { data, error } = await createAuthServer({
		baseUrl: `http://127.0.0.1:${port}/neondb/auth`,
		cookieSecret: SECRET,
		context: () => ({
			getCookies: () => "",
			setCookie: () => {},
			getHeader: () => null,
			getOrigin: () => APP,
			getFramework: () => "test",
		}),
	}).verifyEmail({ query: { token: "a", callbackURL: internalUrl } });
	expect(data).toBeNull();
	expect(error).toMatchObject({ code: "bad_jwt", status: 401 });
	expect(internalHits).toEqual([]);
});

describe("createAuthClient outside a browser page", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const runtimes: [string, Record<string, unknown>][] = [
		["Node.js", {}],
		[
			"a worker runtime with location and no window",
			{ location: new URL(APP) },
		],
		[
			"a worker runtime with self and WorkerGlobalScope",
			{
				self: globalThis,
				WorkerGlobalScope: function WorkerGlobalScope() {},
				location: new URL(APP),
			},
		],
		[
			"Deno with a window",
			{ Deno: {}, window: globalThis, location: new URL(APP) },
		],
		[
			"Deno with a window and a document",
			{ Deno: {}, window: globalThis, document: {} },
		],
		["Bun", { Bun: {} }],
		[
			"React Native",
			{ window: globalThis, navigator: { product: "ReactNative" } },
		],
		[
			"a window that is not the global object",
			{ window: {}, document: {} },
		],
	];

	test.each(
		runtimes,
	)("does not follow the redirect in %s", async (_, globals) => {
		const client = createAuthClient(baseUrl);
		for (const [name, value] of Object.entries(globals))
			vi.stubGlobal(name, value);
		const { data } = await client.verifyEmail(
			{ query: { token: "a", callbackURL: internalUrl } },
			{ headers: { origin: APP } },
		);
		expect(data).toEqual({ status: true, user: null });
		expect(authHits).toEqual(["/neondb/auth/verify-email"]);
		expect(internalHits).toEqual([]);
	});

	test("a browser page sends the request with fetch as it is", async () => {
		const client = createAuthClient(baseUrl);
		vi.stubGlobal("window", globalThis);
		vi.stubGlobal("document", {});
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ status: true, user: null }));
		onTestFinished(() => fetchSpy.mockRestore());
		await client.verifyEmail(
			{ query: { token: "a", callbackURL: internalUrl } },
			{ headers: { origin: APP } },
		);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(new URL(String(url)).searchParams.get("callbackURL")).toBe(
			internalUrl,
		);
		expect(init?.redirect).toBeUndefined();
	});
});
