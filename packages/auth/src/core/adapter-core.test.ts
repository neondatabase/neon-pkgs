import {
	createAuthClient,
	getGlobalBroadcastChannel,
} from "better-auth/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	test,
	vi,
} from "vitest";
import {
	AuthApiError,
	type AuthError,
} from "../adapters/supabase/auth-interface";
import type { BetterAuthInstance } from "../types";
import { FORCE_FETCH_HEADER, NeonAuthAdapterCore } from "./adapter-core";
import type { AuthHttpError } from "./better-auth-helpers";
import {
	BETTER_AUTH_METHODS_CACHE,
	BETTER_AUTH_METHODS_HOOKS,
} from "./better-auth-methods";
import { SESSION_CACHE_TTL_MS } from "./constants";
import type { CachedSessionData } from "./session-cache-manager";

/**
 * Test harness that exposes the customFetchImpl from the abstract
 * NeonAuthAdapterCore so we can exercise its error-handling branches.
 */
class TestAdapter extends NeonAuthAdapterCore {
	getBetterAuthInstance(): BetterAuthInstance {
		return {} as BetterAuthInstance;
	}

	getCustomFetchImpl() {
		const fetchOptions = this.betterAuthOptions.fetchOptions as {
			customFetchImpl: (
				url: string | URL | Request,
				init?: RequestInit,
			) => Promise<Response>;
		};
		return fetchOptions.customFetchImpl;
	}

	getPlugins() {
		return this.betterAuthOptions.plugins;
	}
}

class TwoFactorClientAdapter extends NeonAuthAdapterCore {
	private readonly client = createAuthClient(this.betterAuthOptions);

	getBetterAuthInstance(): BetterAuthInstance {
		return this.client as unknown as BetterAuthInstance;
	}

	getVanillaClient() {
		return this.client;
	}
}

const TEST_URL = "https://auth.example.com/api/auth/sign-in/email";
const OAUTH_TOKEN_URL = "https://auth.example.com/api/auth/oauth2/token";
const OAUTH_CONTINUE_URL = "https://auth.example.com/api/auth/oauth2/continue";
const NON_OAUTH_NOT_FOUND_URL = "https://auth.example.com/api/auth/get-thing";

const sessionData = (token = "old-token") => {
	const now = new Date();
	return {
		session: {
			id: `session-${token}`,
			userId: "u1",
			token,
			expiresAt: new Date(now.getTime() + 3_600_000),
			createdAt: now,
			updatedAt: now,
		},
		user: {
			id: "u1",
			email: "user@example.com",
			name: "User",
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		},
	};
};

const userSession = (userId: string, token: string): CachedSessionData => {
	const data = sessionData(token);
	data.session.userId = userId;
	data.user.id = userId;
	return data;
};

type PostSpy = { mock: { calls: unknown[][] } };

const neonEvents = (spy: PostSpy) =>
	spy.mock.calls
		.map(
			([message]) =>
				(
					message as {
						data?: { trigger?: string; sessionData?: unknown };
					}
				).data,
		)
		.filter(
			(data): data is { trigger: string; sessionData: unknown } =>
				data !== undefined && "sessionData" in data,
		);

/** Delivers a message the way a storage event from another tab does. */
const deliverFromOtherTab = (data: Record<string, unknown>) => {
	const channel = getGlobalBroadcastChannel() as unknown as {
		listeners: Set<(message: unknown) => void>;
	};
	for (const listener of channel.listeners) {
		listener({ event: "session", data, clientId: "another-tab" });
	}
};

const emittedTriggers = (spy: PostSpy) =>
	neonEvents(spy).map((data) => data.trigger);

const emitted = (spy: PostSpy, trigger: string) =>
	neonEvents(spy)
		.filter((data) => data.trigger === trigger)
		.map((data) => data.sessionData);

describe("NeonAuthAdapterCore two-factor client", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();
		BETTER_AUTH_METHODS_CACHE.clearPendingSignIn();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("registers the two-factor plugin", () => {
		const adapter = new TestAdapter({
			baseURL: "https://auth.example.com",
		});

		expect(adapter.getPlugins().map((plugin) => plugin.id)).toContain(
			"two-factor",
		);
	});

	test("types every two-factor client method", () => {
		expectTypeOf<keyof BetterAuthInstance["twoFactor"]>().toEqualTypeOf<
			| "enable"
			| "getTotpUri"
			| "verifyTotp"
			| "sendOtp"
			| "verifyOtp"
			| "verifyBackupCode"
			| "generateBackupCodes"
			| "disable"
		>();
	});

	test("sendOtp with no body uses POST", async () => {
		const fetchMock = vi.fn(
			async (_input: string | URL | Request, _init?: RequestInit) =>
				Response.json({ status: true }),
		);
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getBetterAuthInstance();

		await client.twoFactor.sendOtp();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
			"/two-factor/send-otp",
		);
		expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
	});

	test("calls onTwoFactorRedirect for a challenged sign-in", async () => {
		const onTwoFactorRedirect = vi.fn();
		globalThis.fetch = vi.fn(async () =>
			Response.json({
				twoFactorRedirect: true,
				twoFactorMethods: ["totp", "otp"],
			}),
		) as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
			twoFactor: { onTwoFactorRedirect },
		}).getBetterAuthInstance();

		await client.signIn.email({
			email: "user@example.com",
			password: "pw-12345678",
		});

		expect(onTwoFactorRedirect).toHaveBeenCalledWith({
			twoFactorMethods: ["totp", "otp"],
		});
	});

	test("a challenged sign-in clears a previously cached user's session", async () => {
		BETTER_AUTH_METHODS_CACHE.setCachedSession(sessionData());
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/sign-in/email")) {
				return Response.json({
					twoFactorRedirect: true,
					twoFactorMethods: ["totp"],
				});
			}
			return Response.json(null);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getBetterAuthInstance();

		await client.signIn.email({
			email: "other@example.com",
			password: "pw-12345678",
		});

		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("verifyTotp refreshes getSession instead of serving the challenged cache", async () => {
		const oldSession = sessionData();
		BETTER_AUTH_METHODS_CACHE.setCachedSession(oldSession);
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/two-factor/verify-totp")) {
				return Response.json({
					token: "new-token",
					user: oldSession.user,
				});
			}
			return Response.json(sessionData("new-token"));
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		await client.twoFactor.verifyTotp({ code: "123456" });
		await client.getSession();

		expect(
			fetchMock.mock.calls.some(([input]) =>
				String(input instanceof Request ? input.url : input).includes(
					"/get-session",
				),
			),
		).toBe(true);
	});

	test.each([
		[
			"disable",
			(client: BetterAuthInstance) =>
				client.twoFactor.disable({ password: "pw-12345678" }),
		],
		[
			'enable({ method: "otp" })',
			(client: BetterAuthInstance) =>
				client.twoFactor.enable({
					password: "pw-12345678",
					method: "otp",
				}),
		],
	] as const)("%s refreshes the rotated session", async (_name, mutate) => {
		BETTER_AUTH_METHODS_CACHE.setCachedSession(sessionData());
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/two-factor/")) {
				return Response.json({ status: true });
			}
			return Response.json(sessionData("rotated-token"));
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getBetterAuthInstance();

		await mutate(client);
		await client.getSession();

		expect(
			fetchMock.mock.calls.some(([input]) =>
				String(input instanceof Request ? input.url : input).includes(
					"/get-session",
				),
			),
		).toBe(true);
	});

	test("verifyTotp updates the subscribed useSession store", async () => {
		let token = "old-token";
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/two-factor/verify-totp")) {
				token = "new-token";
				return Response.json({ token, user: sessionData(token).user });
			}
			return Response.json(sessionData(token));
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();
		const unsubscribe = client.useSession.subscribe(() => {});

		await client.twoFactor.verifyTotp({ code: "123456" });
		await vi.waitFor(() =>
			expect(client.useSession.get().data?.session.token).toBe(
				"new-token",
			),
		);
		unsubscribe();
	});

	test("a two-factor refresh retains the previous token for refresh detection", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(sessionData());

		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess({ status: true });
		const rotatedSession = sessionData("rotated-token");
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(rotatedSession);
		expect(postSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					trigger: "TOKEN_REFRESHED",
					sessionData: expect.objectContaining({
						session: expect.objectContaining({
							token: "rotated-token",
						}),
					}),
				}),
			}),
		);
	});

	test("an expiry refresh with a different token emits TOKEN_REFRESHED", async () => {
		vi.useFakeTimers();
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			sessionData("current-token"),
		);
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			sessionData("current-token"),
		);
		postSpy.mockClear();

		vi.advanceTimersByTime(SESSION_CACHE_TTL_MS + 1);
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			sessionData("refreshed-token"),
		);

		expect(postSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					trigger: "TOKEN_REFRESHED",
					sessionData: expect.objectContaining({
						session: expect.objectContaining({
							token: "refreshed-token",
						}),
					}),
				}),
			}),
		);
	});

	test.each([
		["a getSession for another user", async () => {}],
		[
			"a two-factor mutation followed by a getSession for another user",
			async () => {
				await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess({
					status: true,
				});
			},
		],
	] as const)("an account switch through %s emits SIGNED_IN for the new user", async (_name, beforeSwitch) => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "user-a-token"),
		);
		await beforeSwitch();

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "user-b-token"),
			undefined,
			BETTER_AUTH_METHODS_CACHE.currentGeneration(),
		);

		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(emitted(postSpy, "SIGNED_IN")[0]).toMatchObject({
			user: { id: "u2" },
			session: { token: "user-b-token" },
		});
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);

		postSpy.mockClear();
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "user-b-rotated"),
		);
		expect(emittedTriggers(postSpy)).toEqual(["TOKEN_REFRESHED"]);
	});

	test("an account switch after the session cache expired emits SIGNED_IN for the new user", async () => {
		vi.useFakeTimers();
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "a-token"),
		);
		vi.advanceTimersByTime(SESSION_CACHE_TTL_MS + 1);

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "b-token"),
			undefined,
			BETTER_AUTH_METHODS_CACHE.currentGeneration(),
		);

		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
	});

	test("verifying a challenged sign-in emits SIGNED_IN once with the new session", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "previous-user-token"),
		);
		const signedIn = userSession("u2", "verified-token");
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
					token: "verified-token",
					user: signedIn.user,
				});
			}
			return Response.json(signedIn);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		await client.signIn.email({
			email: "other@example.com",
			password: "pw-12345678",
		});
		expect(emittedTriggers(postSpy)).toEqual([]);

		await client.twoFactor.verifyTotp({ code: "123456" });
		await client.getSession();
		await client.getSession();

		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(emitted(postSpy, "SIGNED_IN")[0]).toMatchObject({
			user: { id: "u2" },
			session: { token: "verified-token" },
		});
	});

	test("a session fetch for another user that resolves after a verify is discarded", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userA = userSession("u1", "user-a-token");
		const userB = userSession("u2", "user-b-token");
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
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
			sessionFetches += 1;
			if (sessionFetches === 1) {
				return new Promise<Response>((resolve) => {
					resolveStaleFetch = resolve;
				});
			}
			return Response.json(userB);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		await client.signIn.email({
			email: "b@example.com",
			password: "pw-12345678",
		});
		await client.twoFactor.verifyTotp({ code: "123456" });
		resolveStaleFetch(Response.json(userA));
		await staleFetch;
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();

		await client.getSession();

		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(emitted(postSpy, "SIGNED_IN")[0]).toMatchObject({
			user: { id: "u2" },
		});
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
	});

	test("a stale session for the known user cannot overwrite a pending sign-in for another user", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "a-token"),
		);
		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ token: "b-token", user: userSession("u2", "b-token").user },
			"https://auth.example.com/api/auth/two-factor/verify-totp",
		);

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u1", "a-rotated"),
		);
		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "b-token"),
		);
		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
	});

	test("a direct sign-in replaces a pending two-factor sign-in", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ token: "b-token", user: userSession("u2", "b-token").user },
			"https://auth.example.com/api/auth/two-factor/verify-totp",
		);
		await BETTER_AUTH_METHODS_HOOKS.signIn.onSuccess(
			userSession("u3", "c-token"),
		);
		postSpy.mockClear();
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u3", "c-rotated"),
		);

		expect(emittedTriggers(postSpy)).toEqual(["TOKEN_REFRESHED"]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u3",
		);
	});

	test("a session fetch started after the verify is accepted for whichever user the server returns", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userB = userSession("u2", "user-b-token");
		const userC = userSession("u3", "user-c-token");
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
			return Response.json(userC);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		await client.signIn.email({
			email: "b@example.com",
			password: "pw-12345678",
		});
		await client.twoFactor.verifyTotp({ code: "123456" });
		const session = await client.getSession();
		await client.getSession();

		expect(session.data?.user.id).toBe("u3");
		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(emitted(postSpy, "SIGNED_IN")[0]).toMatchObject({
			user: { id: "u3" },
		});
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u3",
		);
	});

	test("a getSession started after the verify does not join a fetch started before it", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userA = userSession("u1", "user-a-token");
		const userB = userSession("u2", "user-b-token");
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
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
			sessionFetches += 1;
			if (sessionFetches === 1) {
				return new Promise<Response>((resolve) => {
					resolveStaleFetch = resolve;
				});
			}
			return Response.json(userB);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		await client.signIn.email({
			email: "b@example.com",
			password: "pw-12345678",
		});
		await client.twoFactor.verifyTotp({ code: "123456" });
		const joinedFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(2));
		resolveStaleFetch(Response.json(userA));
		const [, joined] = await Promise.all([staleFetch, joinedFetch]);

		expect(joined.data?.user.id).toBe("u2");
		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
		expect(emitted(postSpy, "SIGNED_IN")[0]).toMatchObject({
			user: { id: "u2" },
		});
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
	});
	test.each([
		[
			"a direct sign-in",
			"/sign-in/email",
			(client: ReturnType<TwoFactorClientAdapter["getVanillaClient"]>) =>
				client.signIn.email({
					email: "c@example.com",
					password: "pw-12345678",
				}),
		],
		[
			"a sign-up",
			"/sign-up/email",
			(client: ReturnType<TwoFactorClientAdapter["getVanillaClient"]>) =>
				client.signUp.email({
					email: "c@example.com",
					password: "pw-12345678",
					name: "C",
				}),
		],
	] as const)("a stale fetch for the previous user cannot overwrite %s", async (_name, path, authenticate) => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userA = userSession("u1", "user-a-token");
		const userC = userSession("u3", "user-c-token");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(userA);
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes(path)) {
				return Response.json(userC);
			}
			sessionFetches += 1;
			if (sessionFetches === 1) {
				return new Promise<Response>((resolve) => {
					resolveStaleFetch = resolve;
				});
			}
			return Response.json(userC);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		await authenticate(client);
		postSpy.mockClear();
		resolveStaleFetch(Response.json(userA));
		await staleFetch;

		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u3",
		);
	});

	test.each([
		[
			"a challenged sign-in",
			(client: ReturnType<TwoFactorClientAdapter["getVanillaClient"]>) =>
				client.signIn.email({
					email: "b@example.com",
					password: "pw-12345678",
				}),
		],
		[
			"a sign-out",
			(client: ReturnType<TwoFactorClientAdapter["getVanillaClient"]>) =>
				client.signOut(),
		],
	] as const)("a fetch started before %s cannot bring the previous session back", async (_name, act) => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userA = userSession("u1", "user-a-token");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(userA);
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/sign-in/email")) {
				return Response.json({
					twoFactorRedirect: true,
					twoFactorMethods: ["totp"],
				});
			}
			if (url.includes("/sign-out")) {
				return Response.json({ success: true });
			}
			sessionFetches += 1;
			return new Promise<Response>((resolve) => {
				resolveStaleFetch = resolve;
			});
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		await act(client);
		postSpy.mockClear();
		resolveStaleFetch(Response.json(userA));
		await staleFetch;

		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("a fetch in flight when another tab signs out cannot bring the session back", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userA = userSession("u1", "user-a-token");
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
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		deliverFromOtherTab({ trigger: "signout" });
		resolveStaleFetch(Response.json(userA));
		await staleFetch;

		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("after another tab changes the session, a fetch for the old user still in flight cannot win", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const userA = userSession("u1", "user-a-token");
		const userB = userSession("u2", "user-b-token");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(userA);
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
		globalThis.fetch = vi.fn(async () => {
			sessionFetches += 1;
			if (sessionFetches === 1) {
				return new Promise<Response>((resolve) => {
					resolveStaleFetch = resolve;
				});
			}
			return Response.json(userB);
		}) as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		deliverFromOtherTab({ trigger: "getSession" });
		const refetched = await client.getSession();
		resolveStaleFetch(Response.json(userA));
		await staleFetch;

		expect(refetched.data?.user.id).toBe("u2");
		expect(emitted(postSpy, "SIGNED_IN")).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.id).toBe(
			"u2",
		);
	});

	test.each([
		"getSession",
		"updateUser",
	])("a fetch for the old user that resolves right after another tab's %s trigger is not cached", async (trigger) => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "a-token"),
		);
		BETTER_AUTH_METHODS_CACHE.clearCachedSession();
		let resolveStaleFetch: (response: Response) => void = () => {};
		let sessionFetches = 0;
		globalThis.fetch = vi.fn(async () => {
			sessionFetches += 1;
			return new Promise<Response>((resolve) => {
				resolveStaleFetch = resolve;
			});
		}) as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		const staleFetch = client.getSession();
		await vi.waitFor(() => expect(sessionFetches).toBe(1));
		deliverFromOtherTab({ trigger });
		resolveStaleFetch(Response.json(userSession("u1", "a-token")));
		await staleFetch;

		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("a two-factor call that finishes during sign-out keeps the sign-out guard", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "a-token"),
		);
		BETTER_AUTH_METHODS_HOOKS.signOut.onRequest({} as never);

		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ status: true },
			"https://auth.example.com/api/auth/two-factor/disable",
		);
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u1", "a-rotated"),
			undefined,
			BETTER_AUTH_METHODS_CACHE.currentGeneration(),
		);

		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("an enrollment verify by the signed-in user emits no SIGNED_IN", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		const current = userSession("u1", "current-token");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(current);
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("/two-factor/verify-totp")) {
				return Response.json({
					token: "current-token",
					user: current.user,
				});
			}
			return Response.json(current);
		});
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
		const client = new TwoFactorClientAdapter({
			baseURL: "https://auth.example.com",
		}).getVanillaClient();

		await client.twoFactor.verifyTotp({ code: "123456" });
		await client.getSession();

		expect(emittedTriggers(postSpy)).toEqual([]);
	});

	test("an enrollment verify after the session cache expired emits no SIGNED_IN", async () => {
		vi.useFakeTimers();
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "current"),
		);
		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ totpURI: "otpauth://totp/x", backupCodes: [] },
			"https://auth.example.com/api/auth/two-factor/enable",
		);
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u1", "current"),
		);
		vi.advanceTimersByTime(SESSION_CACHE_TTL_MS + 1);
		postSpy.mockClear();

		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ token: "current", user: userSession("u1", "current").user },
			"https://auth.example.com/api/auth/two-factor/verify-totp",
		);
		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u1", "current"),
		);

		expect(emittedTriggers(postSpy)).not.toContain("SIGNED_IN");
	});

	test("a different user's session resolving during sign-out is neither cached nor announced", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		BETTER_AUTH_METHODS_CACHE.setCachedSession(
			userSession("u1", "a-token"),
		);
		BETTER_AUTH_METHODS_HOOKS.signOut.onRequest({} as never);

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "b-token"),
		);

		expect(emittedTriggers(postSpy)).toEqual([]);
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
	});

	test("a pending two-factor sign-in survives a session store clearing the cache", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ token: "verified-token", user: userSession("u2", "x").user },
			"https://auth.example.com/api/auth/two-factor/verify-totp",
		);
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "verified-token"),
		);

		expect(emittedTriggers(postSpy)).toEqual(["SIGNED_IN"]);
	});

	test("a pending two-factor sign-in does not survive a sign-out", async () => {
		const postSpy = vi.spyOn(getGlobalBroadcastChannel(), "post");
		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess(
			{ token: "verified-token", user: userSession("u2", "x").user },
			"https://auth.example.com/api/auth/two-factor/verify-otp",
		);
		await BETTER_AUTH_METHODS_HOOKS.signOut.onSuccess(null);
		postSpy.mockClear();

		await BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
			userSession("u2", "later-token"),
		);

		expect(emittedTriggers(postSpy)).toEqual([]);
	});

	test("refresh detection tolerates a missing previous user", async () => {
		const malformedSession = sessionData() as unknown as CachedSessionData;
		(malformedSession as { user?: CachedSessionData["user"] }).user =
			undefined;
		BETTER_AUTH_METHODS_CACHE.setCachedSession(malformedSession);
		await BETTER_AUTH_METHODS_HOOKS.twoFactor.onSuccess({ status: true });

		expect(() =>
			BETTER_AUTH_METHODS_HOOKS.getSession.onSuccess(
				sessionData("refreshed-token"),
				undefined,
				BETTER_AUTH_METHODS_CACHE.currentGeneration(),
			),
		).not.toThrow();
	});
});

describe("NeonAuthAdapterCore customFetchImpl error normalization", () => {
	const originalFetch = globalThis.fetch;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		fetchMock = vi.fn();
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	describe("main customFetchImpl branch", () => {
		test("a non-OAuth route with an error body keeps the generic message and exposes no OAuth fields", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						error: "Not Found",
						error_description: "upstream detail",
					},
					{
						status: 404,
						statusText: "Not Found",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(NON_OAUTH_NOT_FOUND_URL, {
					method: "POST",
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err.message).toBe("HTTP 404 Not Found");
			expect(err.status).toBe(404);
			expect(err.oauthError).toBeUndefined();
			expect(err.oauthErrorDescription).toBeUndefined();
			expect(err.error).toEqual({
				error: "Not Found",
				error_description: "upstream detail",
				status: 404,
			});
		});

		test("surfaces OAuth error and error_description from an RFC 6749 error body", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						error: "invalid_grant",
						error_description: "The authorization code has expired",
					},
					{
						status: 400,
						statusText: "Bad Request",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(OAUTH_TOKEN_URL, {
					method: "POST",
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err).toBeInstanceOf(AuthApiError);
			expect(err.message).toBe("The authorization code has expired");
			expect(err.status).toBe(400);
			expect(err.code).toBe("validation_failed");
			expect(err.oauthError).toBe("invalid_grant");
			expect(err.oauthErrorDescription).toBe(
				"The authorization code has expired",
			);
			expect(err.error).toEqual({
				error: "invalid_grant",
				error_description: "The authorization code has expired",
				status: 400,
			});
		});

		test("falls back to the OAuth error for the message when there is no error_description", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{ error: "invalid_client" },
					{
						status: 401,
						statusText: "Unauthorized",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(OAUTH_CONTINUE_URL, {
					method: "POST",
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err.message).toBe("invalid_client");
			expect(err.code).toBe("invalid_credentials");
			expect(err.oauthError).toBe("invalid_client");
			expect(err.oauthErrorDescription).toBeUndefined();
		});

		test("the code of an OAuth route error comes from the HTTP status, not from the description text", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();
			const rejection = async (
				url: string,
				status: number,
				statusText: string,
				body: Record<string, string>,
			) => {
				fetchMock.mockResolvedValueOnce(
					Response.json(body, {
						status,
						statusText,
						headers: { "Content-Type": "application/json" },
					}),
				);
				try {
					await customFetchImpl(url, { method: "GET" });
				} catch (error) {
					return error as AuthHttpError;
				}
				throw new Error("expected the request to reject");
			};

			const expired = await rejection(
				"https://auth.example.com/api/auth/oauth2/userinfo",
				401,
				"Unauthorized",
				{
					error: "invalid_token",
					error_description: "The access token expired",
				},
			);
			expect(expired.message).toBe("The access token expired");
			expect(expired.code).toBe("invalid_credentials");
			expect(expired.oauthError).toBe("invalid_token");

			const callback = await rejection(
				OAUTH_TOKEN_URL,
				400,
				"Bad Request",
				{
					error: "invalid_request",
					error_description: "Invalid callback for this request",
				},
			);
			expect(callback.message).toBe("Invalid callback for this request");
			expect(callback.code).toBe("validation_failed");
			expect(callback.oauthError).toBe("invalid_request");
		});

		test("Better Auth message and code win over error and error_description", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						message: "User not found",
						code: "USER_NOT_FOUND",
						error: "invalid_grant",
						error_description: "ignored for the message",
					},
					{
						status: 400,
						statusText: "Bad Request",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(OAUTH_TOKEN_URL, {
					method: "POST",
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err.code).toBe("user_not_found");
			expect(err.message).toBe("User not found");
			expect(err.oauthError).toBe("invalid_grant");
			expect(err.oauthErrorDescription).toBe("ignored for the message");
		});

		test("throws AuthApiError with .status and .code when upstream returns JSON with code", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						message: "Invalid email or password",
						code: "INVALID_EMAIL_OR_PASSWORD",
					},
					{
						status: 401,
						statusText: "Unauthorized",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			await expect(
				customFetchImpl(TEST_URL, { method: "POST" }),
			).rejects.toSatisfy((err: unknown) => {
				expect(err).toBeInstanceOf(AuthApiError);
				const apiErr = err as AuthApiError;
				expect(apiErr.status).toBe(401);
				expect(apiErr.code).toBe("invalid_credentials");
				return true;
			});
		});

		test("throws AuthError with a typed .code (not forged from .status) when upstream lacks code", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			// Body with no `code` field. Before the fix, the call site threw
			// `new Error(body.message)` with `.status` monkey-patched on, so
			// `.code` was undefined. After the fix, the helper maps to a typed
			// AuthErrorCode string — never numeric, never the HTTP status.
			fetchMock.mockResolvedValueOnce(
				Response.json(
					{ message: "Something went wrong" },
					{
						status: 418,
						statusText: "I'm a teapot",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(TEST_URL, { method: "POST" });
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(Error);
			// `.code` is a typed string, never undefined or the stringified status.
			const code = (thrown as AuthError).code;
			expect(typeof code).toBe("string");
			expect(code).not.toBe("418");
			expect(code).not.toBe(String((thrown as AuthError).status));
		});

		test("thrown error is an AuthApiError instance (consumer narrowing works)", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{ message: "Nope" },
					{
						status: 401,
						statusText: "Unauthorized",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			try {
				await customFetchImpl(TEST_URL, { method: "POST" });
				throw new Error("customFetchImpl should have thrown");
			} catch (error) {
				// Consumer pattern: `catch (err) { if (err instanceof AuthApiError) ... }`
				if (error instanceof AuthApiError) {
					expect(typeof error.status).toBe("number");
					expect(typeof error.code).toBe("string");
					expect(typeof error.message).toBe("string");
				} else {
					throw new Error(
						`Expected AuthApiError but got: ${error?.constructor?.name ?? typeof error}`,
					);
				}
			}
		});

		test("returns response untouched when upstream is 2xx", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{ user: { id: "u1" } },
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			const result = await customFetchImpl(TEST_URL, { method: "POST" });
			expect(result.ok).toBe(true);
			expect(result.status).toBe(200);
		});
	});

	describe("force-fetch branch (X-Force-Fetch header)", () => {
		test("a non-OAuth route with an error body keeps the generic message and exposes no OAuth fields", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						error: "Not Found",
						error_description: "upstream detail",
					},
					{
						status: 404,
						statusText: "Not Found",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(NON_OAUTH_NOT_FOUND_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err.message).toBe("HTTP 404 Not Found");
			expect(err.status).toBe(404);
			expect(err.oauthError).toBeUndefined();
			expect(err.oauthErrorDescription).toBeUndefined();
			expect(err.error).toEqual({
				error: "Not Found",
				error_description: "upstream detail",
				status: 404,
			});
		});

		test("surfaces OAuth error and error_description from an RFC 6749 error body", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						error: "invalid_grant",
						error_description: "The authorization code has expired",
					},
					{
						status: 400,
						statusText: "Bad Request",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(OAUTH_TOKEN_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err).toBeInstanceOf(AuthApiError);
			expect(err.message).toBe("The authorization code has expired");
			expect(err.status).toBe(400);
			expect(err.code).toBe("validation_failed");
			expect(err.oauthError).toBe("invalid_grant");
			expect(err.oauthErrorDescription).toBe(
				"The authorization code has expired",
			);
			expect(err.error).toEqual({
				error: "invalid_grant",
				error_description: "The authorization code has expired",
				status: 400,
			});
		});

		test("falls back to the OAuth error for the message when there is no error_description", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{ error: "invalid_client" },
					{
						status: 401,
						statusText: "Unauthorized",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(OAUTH_CONTINUE_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err.message).toBe("invalid_client");
			expect(err.code).toBe("invalid_credentials");
			expect(err.oauthError).toBe("invalid_client");
			expect(err.oauthErrorDescription).toBeUndefined();
		});

		test("Better Auth message and code win over error and error_description", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						message: "User not found",
						code: "USER_NOT_FOUND",
						error: "invalid_grant",
						error_description: "ignored for the message",
					},
					{
						status: 400,
						statusText: "Bad Request",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(OAUTH_TOKEN_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			const err = thrown as AuthHttpError;
			expect(err.code).toBe("user_not_found");
			expect(err.message).toBe("User not found");
			expect(err.oauthError).toBe("invalid_grant");
			expect(err.oauthErrorDescription).toBe("ignored for the message");
		});

		test("throws AuthApiError with .status and .code on non-2xx", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				Response.json(
					{
						message: "User already exists",
						code: "USER_ALREADY_EXISTS",
					},
					{
						status: 409,
						statusText: "Conflict",
						headers: { "Content-Type": "application/json" },
					},
				),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(TEST_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(AuthApiError);
			expect((thrown as AuthApiError).status).toBe(409);
			expect((thrown as AuthApiError).code).toBe("user_already_exists");
			expect((thrown as AuthHttpError).error).toEqual({
				message: "User already exists",
				code: "USER_ALREADY_EXISTS",
				status: 409,
			});
			expect((thrown as AuthHttpError).statusText).toBe("Conflict");
		});

		test("a non-JSON 502 body yields an empty .error body, statusText and an HTTP message", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				new Response("<html>Bad Gateway</html>", {
					status: 502,
					statusText: "Bad Gateway",
					headers: { "Content-Type": "text/html" },
				}),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(TEST_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			const error = thrown as AuthHttpError;
			expect(error).toBeInstanceOf(AuthApiError);
			expect(error.error).toEqual({ status: 502 });
			expect(error.statusText).toBe("Bad Gateway");
			expect(error.message).toMatch(/HTTP 502/);
		});

		test.each([
			["a JSON array body", "[1,2]"],
			["a JSON string body", '"oops"'],
		])("%s yields only the raw status in .error", async (_name, payload) => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(
				new Response(payload, {
					status: 500,
					statusText: "Internal Server Error",
					headers: { "Content-Type": "application/json" },
				}),
			);

			let thrown: unknown;
			try {
				await customFetchImpl(TEST_URL, {
					method: "POST",
					headers: { [FORCE_FETCH_HEADER]: "1" },
				});
			} catch (error) {
				thrown = error;
			}

			expect((thrown as AuthHttpError).error).toEqual({ status: 500 });
		});

		test("strips X-Force-Fetch header before sending", async () => {
			const adapter = new TestAdapter({
				baseURL: "https://auth.example.com",
			});
			const customFetchImpl = adapter.getCustomFetchImpl();

			fetchMock.mockResolvedValueOnce(Response.json({}, { status: 200 }));

			await customFetchImpl(TEST_URL, {
				method: "GET",
				headers: { [FORCE_FETCH_HEADER]: "1" },
			});

			const callArgs = fetchMock.mock.calls[0];
			const sentInit = callArgs[1] as RequestInit;
			const sentHeaders = sentInit.headers as Headers;
			expect(sentHeaders.has(FORCE_FETCH_HEADER)).toBe(false);
		});
	});
});

describe("NeonAuthAdapterCore get-session verifier cleanup", () => {
	const GET_SESSION_URL = "https://auth.example.com/api/auth/get-session";
	const VERIFIER = "neon_auth_session_verifier";
	let fetchMock: ReturnType<typeof vi.fn>;
	let replaceState: ReturnType<typeof vi.fn>;

	function stubBrowserAt(href: string) {
		replaceState = vi.fn();
		vi.stubGlobal("window", {
			location: { href, search: new URL(href).search },
		});
		vi.stubGlobal("document", {});
		vi.stubGlobal("history", { state: { k: 1 }, replaceState });
	}

	beforeEach(() => {
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	test.each([
		[401, "LINK_SESSION_NOT_FOUND"],
		[403, "LINK_SESSION_MISMATCH"],
		[400, "VERIFICATION_NOT_FOUND"],
	])("strips the verifier from the page URL after a %i get-session", async (status, code) => {
		stubBrowserAt(
			`https://app.example.com/settings?${VERIFIER}=lk.abc&tab=accounts`,
		);
		fetchMock.mockResolvedValueOnce(
			Response.json({ code, message: "link failed" }, { status }),
		);
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await expect(
			customFetchImpl(`${GET_SESSION_URL}?${VERIFIER}=lk.abc`, {
				method: "GET",
			}),
		).rejects.toBeDefined();

		expect(replaceState).toHaveBeenCalledTimes(1);
		expect(replaceState).toHaveBeenCalledWith(
			{ k: 1 },
			"",
			"https://app.example.com/settings?tab=accounts",
		);
	});

	test("strips the verifier after a force-fetched get-session fails", async () => {
		stubBrowserAt(`https://app.example.com/?${VERIFIER}=lk.abc`);
		fetchMock.mockResolvedValueOnce(
			Response.json({ code: "VERIFICATION_NOT_FOUND" }, { status: 400 }),
		);
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await expect(
			customFetchImpl(`${GET_SESSION_URL}?${VERIFIER}=lk.abc`, {
				method: "GET",
				headers: { [FORCE_FETCH_HEADER]: "true" },
			}),
		).rejects.toBeDefined();

		expect(replaceState).toHaveBeenCalledWith(
			{ k: 1 },
			"",
			"https://app.example.com/",
		);
	});

	test("strips the verifier after a successful get-session with a trailing slash", async () => {
		stubBrowserAt(`https://app.example.com/dashboard?${VERIFIER}=v1`);
		fetchMock.mockResolvedValueOnce(
			Response.json({ session: null, user: null }, { status: 200 }),
		);
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await customFetchImpl(`${GET_SESSION_URL}/?${VERIFIER}=v1`, {
			method: "GET",
		});

		expect(replaceState).toHaveBeenCalledWith(
			{ k: 1 },
			"",
			"https://app.example.com/dashboard",
		);
	});

	test("strips the verifier after a successful get-session", async () => {
		stubBrowserAt(`https://app.example.com/dashboard?${VERIFIER}=v1`);
		fetchMock.mockResolvedValueOnce(
			Response.json({ session: null, user: null }, { status: 200 }),
		);
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await customFetchImpl(`${GET_SESSION_URL}?${VERIFIER}=v1`, {
			method: "GET",
		});

		expect(replaceState).toHaveBeenCalledWith(
			{ k: 1 },
			"",
			"https://app.example.com/dashboard",
		);
	});

	test("leaves the page URL alone when the get-session did not carry a verifier", async () => {
		stubBrowserAt(`https://app.example.com/dashboard?${VERIFIER}=v1`);
		fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await expect(
			customFetchImpl(`${GET_SESSION_URL}?disableRefresh=true`, {
				method: "GET",
			}),
		).rejects.toBeDefined();

		expect(replaceState).not.toHaveBeenCalled();
	});

	test.each([
		500, 502, 503, 429, 408, 425,
	])("keeps the verifier after a transient %i get-session", async (status) => {
		stubBrowserAt(`https://app.example.com/dashboard?${VERIFIER}=v1`);
		fetchMock.mockResolvedValueOnce(Response.json({}, { status }));
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await expect(
			customFetchImpl(`${GET_SESSION_URL}?${VERIFIER}=v1&s=${status}`, {
				method: "GET",
			}),
		).rejects.toBeDefined();

		expect(replaceState).not.toHaveBeenCalled();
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
	])("keeps the verifier after %s", async (label, make) => {
		stubBrowserAt(`https://app.example.com/dashboard?${VERIFIER}=v1`);
		fetchMock.mockResolvedValueOnce(make());
		const customFetchImpl = new TestAdapter({
			baseURL: "https://auth.example.com",
		}).getCustomFetchImpl();

		await expect(
			customFetchImpl(
				`${GET_SESSION_URL}?${VERIFIER}=v1&case=${encodeURIComponent(label)}`,
				{ method: "GET" },
			),
		).rejects.toBeDefined();

		expect(replaceState).not.toHaveBeenCalled();
	});
});

describe("NeonAuthAdapterCore verifier on /token before get-session", () => {
	const VERIFIER = "neon_auth_session_verifier";
	const BASE_URL = "https://auth.example.com/api/auth";

	class ClientAdapter extends NeonAuthAdapterCore {
		private readonly client = createAuthClient(this.betterAuthOptions);

		getBetterAuthInstance(): BetterAuthInstance {
			return this.client as unknown as BetterAuthInstance;
		}
	}

	afterEach(() => {
		vi.unstubAllGlobals();
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();
	});

	test("the verifier survives /token and is stripped once get-session redeems it", async () => {
		const pageUrl = `https://app.example.com/settings?${VERIFIER}=lk.abc&tab=accounts`;
		const replaceState = vi.fn();
		vi.stubGlobal("window", {
			location: { href: pageUrl, search: new URL(pageUrl).search },
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		});
		vi.stubGlobal("document", {});
		vi.stubGlobal("history", { state: null, replaceState });

		const now = new Date();
		const later = new Date(now.getTime() + 3_600_000);
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname.endsWith("/token")) {
				return Response.json({ token: "jwt-from-existing-session" });
			}
			return Response.json({
				session: {
					id: "s1",
					userId: "u1",
					token: "session-token",
					expiresAt: later.toISOString(),
					createdAt: now.toISOString(),
					updatedAt: now.toISOString(),
				},
				user: {
					id: "u1",
					email: "user@example.com",
					name: "User",
					emailVerified: true,
					createdAt: now.toISOString(),
					updatedAt: now.toISOString(),
				},
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const client = new ClientAdapter({
			baseURL: BASE_URL,
		}).getBetterAuthInstance() as unknown as ReturnType<
			typeof createAuthClient
		> & { token: () => Promise<unknown> };

		await client.token();

		const tokenUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
		expect(tokenUrl.pathname).toBe("/api/auth/token");
		expect(tokenUrl.searchParams.get(VERIFIER)).toBe("lk.abc");
		expect(replaceState).not.toHaveBeenCalled();

		await client.getSession();

		const sessionUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
		expect(sessionUrl.pathname).toBe("/api/auth/get-session");
		expect(sessionUrl.searchParams.get(VERIFIER)).toBe("lk.abc");
		expect(replaceState).toHaveBeenCalledTimes(1);
		expect(replaceState).toHaveBeenCalledWith(
			null,
			"",
			"https://app.example.com/settings?tab=accounts",
		);
	});
});
