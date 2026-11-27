import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME } from "@/server/constants";
import { neonAuthMiddleware } from "./middleware";

const config = {
	baseUrl: "https://auth.example.com",
	cookies: { secret: "test-secret-at-least-32-characters-long!" },
};

const run = (
	pathname: string,
	extra: { publicRoutes?: string[]; loginUrl?: string } = {},
) =>
	neonAuthMiddleware({ ...config, ...extra })(
		new NextRequest(`https://app.example.com${pathname}`),
	);

describe("neonAuthMiddleware publicRoutes", () => {
	test("redirects a signed-out request to a non-default route to loginUrl", async () => {
		const response = await run("/pricing", { loginUrl: "/auth/sign-in" });
		expect(response.status).toBe(307);
		expect(response.headers.get("location")).toBe(
			"https://app.example.com/auth/sign-in",
		);
	});

	test("skips exact and nested custom public routes", async () => {
		for (const pathname of ["/pricing", "/pricing/team"]) {
			const response = await run(pathname, {
				publicRoutes: ["/pricing"],
			});
			expect(response.headers.get("location")).toBeNull();
			expect(response.headers.get("x-middleware-next")).toBe("1");
		}
	});

	test("still redirects unrelated routes and does not match on a shared prefix", async () => {
		for (const pathname of ["/dashboard", "/pricing-internal"]) {
			const response = await run(pathname, {
				publicRoutes: ["/pricing"],
			});
			expect(response.headers.get("location")).toBe(
				"https://app.example.com/auth/sign-in",
			);
		}
	});

	test("keeps the default skip routes when publicRoutes is set", async () => {
		const response = await run("/auth/reset-password", {
			publicRoutes: ["/pricing"],
		});
		expect(response.headers.get("location")).toBeNull();
	});
});

describe("neonAuthMiddleware publicRoutes validation", () => {
	test.each([
		["an empty string", ""],
		["a slash-only entry", "//"],
		["an entry without a leading slash", "pricing"],
	])("rejects %s", (_name, route) => {
		expect(() =>
			neonAuthMiddleware({ ...config, publicRoutes: [route] }),
		).toThrow(/publicRoutes entries must be paths/);
	});

	test("rejects the empty entry left by a trailing comma in a split list", () => {
		const publicRoutes = "/pricing,/about,".split(",");
		expect(() => neonAuthMiddleware({ ...config, publicRoutes })).toThrow(
			/publicRoutes entries must be paths/,
		);
	});

	test("accepts valid entries, and '/' matches only the home page", async () => {
		const publicRoutes = ["/", "/pricing", "/docs/"];
		expect(() =>
			neonAuthMiddleware({ ...config, publicRoutes }),
		).not.toThrow();

		const home = await run("/", { publicRoutes });
		expect(home.headers.get("location")).toBeNull();

		for (const path of ["/docs", "/docs/intro"]) {
			const docs = await run(path, { publicRoutes });
			expect(docs.headers.get("location")).toBeNull();
		}

		const other = await run("/dashboard", { publicRoutes });
		expect(other.headers.get("location")).toBe(
			"https://app.example.com/auth/sign-in",
		);
	});
});

describe("neonAuthMiddleware basePath", () => {
	const VERIFIER = "neon_auth_session_verifier";
	const challengeCookie = `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=challenge`;
	let fetchMock: ReturnType<typeof vi.fn>;

	const runWithVerifier = (pathAndQuery: string, basePath?: string) =>
		neonAuthMiddleware({ ...config, ...(basePath ? { basePath } : {}) })(
			new NextRequest(`https://app.example.com${pathAndQuery}`, {
				headers: { cookie: challengeCookie },
			}),
		);

	beforeEach(() => {
		fetchMock = vi.fn(async () =>
			Response.json(
				{
					error: "Verification not found",
					code: "VERIFICATION_NOT_FOUND",
				},
				{ status: 400 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	test("passes an API fetch under a custom basePath through to the route handler", async () => {
		const response = await runWithVerifier(
			`/auth/get-session?${VERIFIER}=spent`,
			"/auth",
		);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(response.headers.get("location")).toBeNull();
		expect(response.headers.get("x-middleware-next")).toBe("1");
	});

	test("exchanges the same request when basePath is left at its default", async () => {
		const response = await runWithVerifier(
			`/auth/get-session?${VERIFIER}=spent`,
		);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(response.headers.get("location")).toBe(
			"https://app.example.com/auth/get-session?error=VERIFICATION_NOT_FOUND",
		);
	});

	test("still redirects a page navigation without the verifier", async () => {
		const response = await runWithVerifier(
			`/dashboard?${VERIFIER}=spent`,
			"/auth",
		);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(response.headers.get("location")).toBe(
			"https://app.example.com/dashboard?error=VERIFICATION_NOT_FOUND",
		);
	});

	test("skips authentication under the custom basePath instead of /api/auth", async () => {
		const custom = neonAuthMiddleware({ ...config, basePath: "/auth" });

		const underBasePath = await custom(
			new NextRequest("https://app.example.com/auth/get-session"),
		);
		expect(underBasePath.headers.get("location")).toBeNull();

		const defaultMount = await custom(
			new NextRequest("https://app.example.com/api/auth/get-session"),
		);
		expect(defaultMount.headers.get("location")).toBe(
			"https://app.example.com/auth/sign-in",
		);
	});

	test.each([
		["an empty string", ""],
		["the site root", "/"],
		["a slash-only path", "//"],
		["a path without a leading slash", "api/auth"],
		["a path with a query", "/auth?x=1"],
		["a path with a fragment", "/auth#x"],
		["a path with a trailing slash", "/auth/"],
	])("rejects %s", (_case, basePath) => {
		expect(() => neonAuthMiddleware({ ...config, basePath })).toThrow(
			/basePath must be/,
		);
	});
});
