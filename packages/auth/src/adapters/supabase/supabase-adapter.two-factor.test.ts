import { getGlobalBroadcastChannel } from "better-auth/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BETTER_AUTH_METHODS_CACHE } from "../../core/better-auth-methods";
import type { CachedSessionData } from "../../core/session-cache-manager";
import { AuthApiError } from "./auth-interface";
import { SupabaseAuthAdapter } from "./supabase-adapter";

describe("SupabaseAuthAdapter two-factor challenges", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();
		BETTER_AUTH_METHODS_CACHE.clearPendingSignIn();
		vi.restoreAllMocks();
	});

	test("signInWithPassword returns a typed challenge error without requesting a session", async () => {
		const fetchMock = vi.fn(
			async (_input: string | URL | Request, _init?: RequestInit) =>
				Response.json({
					twoFactorRedirect: true,
					twoFactorMethods: ["totp", "otp"],
				}),
		);
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const adapter = SupabaseAuthAdapter()(
			"https://auth.example.com/api/auth",
		);

		const result = await adapter.signInWithPassword({
			email: "user@example.com",
			password: "pw-12345678",
		});

		expect(result.data).toEqual({ user: null, session: null });
		expect(result.error).toBeInstanceOf(AuthApiError);
		expect(result.error).toMatchObject({
			code: "two_factor_challenge",
			status: 400,
			message: "Two-factor authentication required",
			twoFactorMethods: ["totp", "otp"],
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
			"/sign-in/email",
		);
	});

	test("a stale other-tab session for another user is dropped while a verified sign-in is pending", async () => {
		const userA = sessionFor("u1", "user-a-token");
		const userB = sessionFor("u2", "user-b-token");
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/sign-in/email")) {
				return Response.json({
					twoFactorRedirect: true,
					twoFactorMethods: ["totp"],
				});
			}
			if (url.includes("/two-factor/verify-totp")) {
				return Response.json({
					token: "user-b-token",
					user: userB.user,
				});
			}
			return Response.json(userB);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		BETTER_AUTH_METHODS_CACHE.setCachedSession(userA);
		const adapter = SupabaseAuthAdapter()(
			"https://auth.example.com/api/auth",
		);
		const changes: string[] = [];
		adapter.onAuthStateChange((event, session) => {
			changes.push(`${event}:${session?.user.id ?? "none"}`);
		});
		const client = adapter.getBetterAuthInstance();
		await client.signIn.email({
			email: "b@example.com",
			password: "pw-12345678",
		});
		await client.twoFactor.verifyTotp({ code: "123456" });
		changes.length = 0;
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");

		deliverFromOtherTab("TOKEN_REFRESHED", userA);

		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
		expect(changes).toEqual([]);
		const { data } = await adapter.getSession();
		expect(data.session?.user.id).toBe("u2");
		expect(
			postSpy.mock.calls
				.map(
					([message]) =>
						(message as { data?: { trigger?: string } }).data,
				)
				.filter((d) => d && "sessionData" in d)
				.map((d) => d?.trigger),
		).toEqual(["SIGNED_IN"]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
	});

	test("the pending user's session from another tab is announced once", async () => {
		const userB = sessionFor("u2", "user-b-token");
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/sign-in/email")) {
				return Response.json({
					twoFactorRedirect: true,
					twoFactorMethods: ["totp"],
				});
			}
			if (url.includes("/two-factor/verify-totp")) {
				return Response.json({
					token: "user-b-token",
					user: userB.user,
				});
			}
			return Response.json(userB);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const adapter = SupabaseAuthAdapter()(
			"https://auth.example.com/api/auth",
		);
		const changes: string[] = [];
		adapter.onAuthStateChange((event, session) => {
			changes.push(`${event}:${session?.user.id ?? "none"}`);
		});
		const client = adapter.getBetterAuthInstance();
		await client.signIn.email({
			email: "b@example.com",
			password: "pw-12345678",
		});
		await client.twoFactor.verifyTotp({ code: "123456" });
		changes.length = 0;
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");

		deliverFromOtherTab("SIGNED_IN", userB);
		const { data } = await adapter.getSession();

		expect(data.session?.user.id).toBe("u2");
		const signedIn = [
			...changes.filter((change) => change.startsWith("SIGNED_IN")),
			...postSpy.mock.calls
				.map(
					([message]) =>
						(message as { data?: { trigger?: string } }).data,
				)
				.filter(
					(d) => d && "sessionData" in d && d.trigger === "SIGNED_IN",
				),
		];
		expect(signedIn).toEqual(["SIGNED_IN:u2"]);
	});

	test("a fetch in flight when another tab signs out cannot bring the session back", async () => {
		const userA = sessionFor("u1", "user-a-token");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(userA);
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
		globalThis.fetch = vi.fn(async () => {
			sessionFetches += 1;
			return new Promise<Response>((resolve) => {
				resolveStaleFetch = resolve;
			});
		}) as unknown as typeof globalThis.fetch;
		const adapter = SupabaseAuthAdapter()(
			"https://auth.example.com/api/auth",
		);
		const client = adapter.getBetterAuthInstance();
		const before = sessionFetches;

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(before + 1));
		deliverFromOtherTab("SIGNED_OUT", null);
		resolveStaleFetch(Response.json(userA));
		await staleFetch;

		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("another tab's session for a new user wins over a fetch for the old user still in flight", async () => {
		const userA = sessionFor("u1", "user-a-token");
		const userB = sessionFor("u2", "user-b-token");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(userA);
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
		globalThis.fetch = vi.fn(async () => {
			sessionFetches += 1;
			return new Promise<Response>((resolve) => {
				resolveStaleFetch = resolve;
			});
		}) as unknown as typeof globalThis.fetch;
		const adapter = SupabaseAuthAdapter()(
			"https://auth.example.com/api/auth",
		);
		const changes: string[] = [];
		adapter.onAuthStateChange((event, session) => {
			changes.push(`${event}:${session?.user.id ?? "none"}`);
		});
		const client = adapter.getBetterAuthInstance();
		const before = sessionFetches;
		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(before + 1));
		changes.length = 0;
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");

		deliverFromOtherTab("SIGNED_IN", userB);
		resolveStaleFetch(Response.json(userA));
		await staleFetch;

		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
		expect(changes).toEqual(["SIGNED_IN:u2"]);
		expect(
			postSpy.mock.calls
				.map(
					([message]) =>
						(message as { data?: { trigger?: string } }).data,
				)
				.filter((d) => d && "sessionData" in d),
		).toEqual([]);
	});
});

function sessionFor(userId: string, token: string): CachedSessionData {
	const now = new Date();
	return {
		session: {
			id: `session-${token}`,
			userId,
			token,
			expiresAt: new Date(now.getTime() + 3_600_000),
			createdAt: now,
			updatedAt: now,
		},
		user: {
			id: userId,
			email: `${userId}@example.com`,
			name: userId,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		},
	};
}

/** Delivers a message the way a storage event from another tab does. */
function deliverFromOtherTab(
	trigger: string,
	sessionData: CachedSessionData | null,
) {
	const channel = getGlobalBroadcastChannel() as unknown as {
		listeners: Set<(message: unknown) => void>;
	};
	for (const listener of channel.listeners) {
		listener({
			event: "session",
			data: { trigger, sessionData },
			clientId: "another-tab",
		});
	}
}
