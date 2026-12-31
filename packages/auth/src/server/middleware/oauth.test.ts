import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	NEON_AUTH_LEGACY_SESSION_CHALLENGE_COOKIE_NAME,
	NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME,
} from "../constants";
import * as proxy from "../proxy";
import { exchangeOAuthToken, needsSessionVerification } from "./oauth";

const TEST_SECRET = "test-secret-at-least-32-characters-long!";
const VERIFIER_PARAM = "neon_auth_session_verifier";

describe("needsSessionVerification", () => {
	test("returns true with the canonical challenge cookie", () => {
		const request = new Request(
			`https://example.com/?${VERIFIER_PARAM}=test-verifier`,
			{
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			},
		);

		expect(needsSessionVerification(request)).toBe(true);
	});

	test("returns false when verifier is missing", () => {
		const request = new Request("https://example.com/", {
			headers: {
				Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
			},
		});

		expect(needsSessionVerification(request)).toBe(false);
	});

	test("returns false when challenge cookie is missing", () => {
		const request = new Request(
			`https://example.com/?${VERIFIER_PARAM}=test-verifier`,
		);

		expect(needsSessionVerification(request)).toBe(false);
	});

	test("returns false when no cookies at all", () => {
		const request = new Request(
			`https://example.com/?${VERIFIER_PARAM}=test-verifier`,
		);

		expect(needsSessionVerification(request)).toBe(false);
	});

	test("returns false when neither verifier nor challenge present", () => {
		const request = new Request("https://example.com/");

		expect(needsSessionVerification(request)).toBe(false);
	});

	test("handles multiple cookies correctly", () => {
		const request = new Request(
			`https://example.com/?${VERIFIER_PARAM}=test-verifier`,
			{
				headers: {
					Cookie: `other=value; ${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge; another=123`,
				},
			},
		);

		expect(needsSessionVerification(request)).toBe(true);
	});

	test("handles multiple query parameters correctly", () => {
		const request = new Request(
			`https://example.com/?foo=bar&${VERIFIER_PARAM}=test-verifier&baz=qux`,
			{
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			},
		);

		expect(needsSessionVerification(request)).toBe(true);
	});

	test("returns true with only the legacy challenge cookie", () => {
		const request = new Request(
			`https://example.com/?${VERIFIER_PARAM}=test-verifier`,
			{
				headers: {
					Cookie: `${NEON_AUTH_LEGACY_SESSION_CHALLENGE_COOKIE_NAME}=legacy-challenge`,
				},
			},
		);

		expect(needsSessionVerification(request)).toBe(true);
	});

	test("returns true with both challenge cookie names", () => {
		const request = new Request(
			`https://example.com/?${VERIFIER_PARAM}=test-verifier`,
			{
				headers: {
					Cookie: `${NEON_AUTH_LEGACY_SESSION_CHALLENGE_COOKIE_NAME}=legacy-challenge; ${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=canonical-challenge`,
				},
			},
		);

		expect(needsSessionVerification(request)).toBe(true);
	});
});

describe("exchangeOAuthToken", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test("returns exchange result on successful OAuth flow", async () => {
		// Mock successful upstream response
		const mockUpstreamResponse = Response.json(
			{ session: { id: "session-123" }, user: { id: "user-123" } },
			{
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"Set-Cookie":
						"__Secure-neon-auth.session_token=token-value",
				},
			},
		);

		// Mock the processed response with Set-Cookie headers
		const mockProcessedResponse = new Response("OK", {
			status: 200,
			headers: new Headers({
				"set-cookie": "__Secure-neon-auth.session_token=token-value",
				"Set-Cookie":
					"__Secure-neon-auth.local.session_data=data-value",
			}),
		});

		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(
			mockUpstreamResponse,
		);
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(
			mockProcessedResponse,
		);

		const request = new Request(
			`https://example.com/dashboard?${VERIFIER_PARAM}=test-verifier&other=param`,
			{
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			},
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result).not.toBe(null);
		expect(result?.success).toBe(true);
		expect(result?.cookies).toHaveLength(2);
		expect(result?.cookies[0]).toContain("session_token");

		// Verifier param should be removed from redirect URL
		expect(result?.redirectUrl.searchParams.has(VERIFIER_PARAM)).toBe(
			false,
		);
		// Other params should be preserved
		expect(result?.redirectUrl.searchParams.get("other")).toBe("param");
	});

	test("returns null when verifier is missing", async () => {
		const request = new Request("https://example.com/dashboard", {
			headers: {
				Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
			},
		});

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result).toBe(null);
	});

	test("returns null when challenge cookie is missing", async () => {
		const request = new Request(
			`https://example.com/dashboard?${VERIFIER_PARAM}=test-verifier`,
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result).toBe(null);
	});

	test("returns null when cookie header is missing", async () => {
		const request = new Request(
			`https://example.com/dashboard?${VERIFIER_PARAM}=test-verifier`,
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result).toBe(null);
	});

	test.each([
		[401, "LINK_SESSION_NOT_FOUND"],
		[403, "LINK_SESSION_MISMATCH"],
		[400, "VERIFICATION_NOT_FOUND"],
		[400, "SESSION_CHALLENGE_VALIDATION_FAILED"],
	])("strips the verifier and surfaces the error code on a %i exchange", async (status, code) => {
		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(
			Response.json({ code, message: "link failed" }, { status }),
		);
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(
			Response.json({ code, message: "link failed" }, { status }),
		);

		const request = new Request(
			`https://example.com/settings?${VERIFIER_PARAM}=lk.verifier&tab=accounts`,
			{
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			},
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result?.success).toBe(false);
		expect(result?.redirectUrl.pathname).toBe("/settings");
		expect(result?.redirectUrl.searchParams.has(VERIFIER_PARAM)).toBe(
			false,
		);
		expect(result?.redirectUrl.searchParams.get("tab")).toBe("accounts");
		expect(result?.redirectUrl.searchParams.get("error")).toBe(code);
	});

	test.each([
		[
			"a plain-text 401",
			() => new Response("Unauthorized", { status: 401 }),
		],
		["a 401 without a code", () => Response.json({}, { status: 401 })],
		[
			"a 403 with an unrelated code",
			() => Response.json({ code: "FORBIDDEN" }, { status: 403 }),
		],
		[
			"a 503 carrying a settled code",
			() =>
				Response.json(
					{ code: "VERIFICATION_NOT_FOUND" },
					{ status: 503 },
				),
		],
		[
			"a 500 carrying a settled code",
			() =>
				Response.json(
					{ code: "LINK_SESSION_MISMATCH" },
					{ status: 500 },
				),
		],
	])("returns null and keeps the verifier on %s", async (_case, make) => {
		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(make());
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(make());

		const result = await exchangeOAuthToken(
			new Request(
				`https://example.com/dashboard?${VERIFIER_PARAM}=test-verifier`,
				{
					headers: {
						Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
					},
				},
			),
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result).toBe(null);
	});

	test("keeps an error param the app already put in the URL", async () => {
		const rejected = () =>
			Response.json({ code: "LINK_SESSION_MISMATCH" }, { status: 403 });
		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(rejected());
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(rejected());

		const result = await exchangeOAuthToken(
			new Request(
				`https://example.com/settings?error=app_value&${VERIFIER_PARAM}=lk.verifier`,
				{
					headers: {
						Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
					},
				},
			),
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result?.success).toBe(false);
		expect(result?.redirectUrl.searchParams.has(VERIFIER_PARAM)).toBe(
			false,
		);
		expect(result?.redirectUrl.searchParams.getAll("error")).toEqual([
			"app_value",
		]);
	});

	test("does not forward upstream cookies on a rejected exchange", async () => {
		const rejected = () =>
			Response.json(
				{ code: "LINK_SESSION_MISMATCH" },
				{
					status: 403,
					headers: {
						"Set-Cookie":
							"__Secure-neon-auth.session_token=; Max-Age=0",
					},
				},
			);
		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(rejected());
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(rejected());

		const result = await exchangeOAuthToken(
			new Request(`https://example.com/?${VERIFIER_PARAM}=lk.verifier`, {
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			}),
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result?.success).toBe(false);
		expect(result?.cookies).toEqual([]);
	});

	test.each([
		500, 502, 503, 429, 408, 425,
	])("returns null and keeps the verifier on a transient %i", async (status) => {
		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(
			Response.json({ code: "UPSTREAM_ERROR" }, { status }),
		);
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(
			Response.json({ code: "UPSTREAM_ERROR" }, { status }),
		);

		const result = await exchangeOAuthToken(
			new Request(
				`https://example.com/dashboard?${VERIFIER_PARAM}=lk.verifier`,
				{
					headers: {
						Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
					},
				},
			),
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result).toBe(null);
	});

	test("extracts multiple Set-Cookie headers", async () => {
		const mockUpstreamResponse = Response.json({}, { status: 200 });

		const headers = new Headers();
		headers.append(
			"Set-Cookie",
			"__Secure-neon-auth.session_token=token-value",
		);
		headers.append(
			"Set-Cookie",
			"__Secure-neon-auth.local.session_data=data-value",
		);

		const mockProcessedResponse = new Response("OK", {
			status: 200,
			headers,
		});

		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(
			mockUpstreamResponse,
		);
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(
			mockProcessedResponse,
		);

		const request = new Request(
			`https://example.com/dashboard?${VERIFIER_PARAM}=test-verifier`,
			{
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			},
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result?.cookies).toHaveLength(2);
		expect(result?.cookies[0]).toContain("session_token");
		expect(result?.cookies[1]).toContain("session_data");
	});

	test.each([
		[
			"canonical-only",
			`${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=canonical-challenge`,
		],
		[
			"legacy-only",
			`${NEON_AUTH_LEGACY_SESSION_CHALLENGE_COOKIE_NAME}=legacy-challenge`,
		],
		[
			"both names",
			`${NEON_AUTH_LEGACY_SESSION_CHALLENGE_COOKIE_NAME}=legacy-challenge; ${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=canonical-challenge`,
		],
	])("succeeds with %s challenge cookies", async (_case, cookieHeader) => {
		const mockUpstreamResponse = Response.json({}, { status: 200 });
		const mockProcessedResponse = new Response("OK", {
			status: 200,
			headers: new Headers({
				"Set-Cookie": "__Secure-neon-auth.session_token=token-value",
			}),
		});

		const handleAuthRequest = vi
			.spyOn(proxy, "handleAuthRequest")
			.mockResolvedValue(mockUpstreamResponse);
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(
			mockProcessedResponse,
		);

		const request = new Request(
			`https://example.com/dashboard?${VERIFIER_PARAM}=test-verifier`,
			{ headers: { Cookie: cookieHeader } },
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result?.success).toBe(true);
		expect(handleAuthRequest.mock.calls[0]?.[1].headers.get("cookie")).toBe(
			cookieHeader,
		);
	});

	test("preserves URL path and other query params in redirect", async () => {
		const mockUpstreamResponse = Response.json({}, { status: 200 });
		const mockProcessedResponse = new Response("OK", {
			status: 200,
			headers: new Headers({ "Set-Cookie": "session_token=value" }),
		});

		vi.spyOn(proxy, "handleAuthRequest").mockResolvedValue(
			mockUpstreamResponse,
		);
		vi.spyOn(proxy, "handleAuthResponse").mockResolvedValue(
			mockProcessedResponse,
		);

		const request = new Request(
			`https://example.com/some/path?foo=bar&${VERIFIER_PARAM}=verifier&baz=qux`,
			{
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=test-challenge`,
				},
			},
		);

		const result = await exchangeOAuthToken(
			request,
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(result?.redirectUrl.pathname).toBe("/some/path");
		expect(result?.redirectUrl.searchParams.get("foo")).toBe("bar");
		expect(result?.redirectUrl.searchParams.get("baz")).toBe("qux");
		expect(result?.redirectUrl.searchParams.has(VERIFIER_PARAM)).toBe(
			false,
		);
	});
});

describe("exchangeOAuthToken client-info header", () => {
	const originalNextRuntime = process.env.NEXT_RUNTIME;

	afterEach(() => {
		vi.restoreAllMocks();
		vi.resetModules();
		if (originalNextRuntime === undefined) delete process.env.NEXT_RUNTIME;
		else process.env.NEXT_RUNTIME = originalNextRuntime;
	});

	// The injector caches client info at module init, so the env must be set
	// before the module graph is (re)loaded.
	async function captureUpstream(headers: Record<string, string>) {
		process.env.NEXT_RUNTIME = "nodejs";
		vi.resetModules();
		const { exchangeOAuthToken: run } = await import("./oauth");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({}, { status: 401 }));

		await run(
			new Request(`https://example.com/dashboard?${VERIFIER_PARAM}=v`, {
				headers: {
					Cookie: `${NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME}=c`,
					...headers,
				},
			}),
			"https://auth.example.com",
			TEST_SECRET,
		);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		return new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
	}

	test("stamps X-Neon-Client-Info on the verifier exchange", async () => {
		const upstreamHeaders = await captureUpstream({});

		const info = JSON.parse(
			upstreamHeaders.get("X-Neon-Client-Info") ?? "null",
		);
		expect(info.sdk).toBe("@neon/auth");
		expect(info.framework).toBe("next");
	});

	test("preserves an inbound X-Neon-Client-Info value", async () => {
		const inbound = JSON.stringify({ sdk: "custom", version: "9.9.9" });
		const upstreamHeaders = await captureUpstream({
			"X-Neon-Client-Info": inbound,
		});

		expect(upstreamHeaders.get("X-Neon-Client-Info")).toBe(inbound);
	});
});
