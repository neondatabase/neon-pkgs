import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { getGlobalBroadcastChannel } from "better-auth/client";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { isTwoFactorChallengeError } from "./adapters/supabase/auth-interface";
import { SupabaseAuthAdapter } from "./adapters/supabase/supabase-adapter";
import { BETTER_AUTH_METHODS_CACHE } from "./core/better-auth-methods";
import { createAuthClient } from "./neon-auth";
import {
	type LocalBetterAuth,
	startLocalBetterAuth,
} from "./test/local-better-auth";

/** Node's fetch keeps no cookies, so session and challenge cookies are carried by hand. */
function stubCookieFetch(origin: string): void {
	const jar = new Map<string, string>();
	const realFetch = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		async (input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			headers.set("origin", origin);
			if (jar.size > 0) {
				headers.set("cookie", [...jar.values()].join("; "));
			}
			const response = await realFetch(input, { ...init, headers });
			for (const cookie of response.headers.getSetCookie()) {
				const pair = cookie.split(";")[0] ?? "";
				jar.set(pair.slice(0, pair.indexOf("=")), pair);
			}
			return response;
		},
	);
}

/** The current code for the secret a `otpauth://` URI carries. */
function totpCode(totpURI: string): Promise<string> {
	const secret = new URL(totpURI).searchParams.get("secret") ?? "";
	const raw = new TextDecoder().decode(base32.decode(secret));
	return createOTP(raw, { digits: 6, period: 30 }).totp();
}

type AuthEvent = { trigger: string; sessionData: unknown };

function recordAuthEvents(): AuthEvent[] {
	const events: AuthEvent[] = [];
	const channel = getGlobalBroadcastChannel();
	const post = channel.post.bind(channel);
	vi.spyOn(channel, "post").mockImplementation((message) => {
		const data = (message as { data?: Partial<AuthEvent> }).data;
		if (data && "sessionData" in data && data.trigger) {
			events.push({
				trigger: data.trigger,
				sessionData: data.sessionData,
			});
		}
		return post(message);
	});
	return events;
}

describe("two-factor sign-in against Better Auth with the two-factor plugin", () => {
	let local: LocalBetterAuth;

	beforeAll(async () => {
		local = await startLocalBetterAuth();
	});

	afterAll(async () => {
		await local.close();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();
		BETTER_AUTH_METHODS_CACHE.clearPendingSignIn();
	});

	test("a TOTP challenge caches nothing, and its verification emits SIGNED_IN with the cached session", async () => {
		stubCookieFetch(local.origin);
		const auth = createAuthClient(local.authUrl);
		const email = "two-factor@example.com";
		const password = "secret-password";
		const signUp = await auth.signUp.email({
			email,
			password,
			name: "Two Factor",
		});
		expect(signUp.error).toBeNull();
		await auth.getSession();

		const enabled = await auth.twoFactor.enable({ password });
		expect(enabled.error).toBeNull();
		const totpURI =
			enabled.data && "totpURI" in enabled.data
				? enabled.data.totpURI
				: "";
		const events = recordAuthEvents();
		const enrolled = await auth.twoFactor.verifyTotp({
			code: await totpCode(totpURI),
		});
		expect(enrolled.error).toBeNull();
		await auth.getSession();
		expect(events.map((event) => event.trigger)).not.toContain("SIGNED_IN");

		await auth.signOut();
		events.length = 0;

		const signIn = await auth.signIn.email({ email, password });
		expect(signIn.data).toMatchObject({
			twoFactorRedirect: true,
			twoFactorMethods: ["totp", "otp"],
		});
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()).toBeNull();
		expect(events).toEqual([]);

		const verified = await auth.twoFactor.verifyTotp({
			code: await totpCode(totpURI),
		});
		expect(verified.error).toBeNull();
		const session = await auth.getSession();
		await auth.getSession();

		expect(session.data?.user.email).toBe(email);
		expect(events.map((event) => event.trigger)).toEqual(["SIGNED_IN"]);
		expect(events[0]?.sessionData).toMatchObject({
			user: { email },
			session: { token: session.data?.session.token },
		});
		expect(BETTER_AUTH_METHODS_CACHE.getCachedSession()?.user.email).toBe(
			email,
		);
	});

	test("the Supabase adapter completes a challenge through getBetterAuthInstance().twoFactor", async () => {
		stubCookieFetch(local.origin);
		const email = "supabase-two-factor@example.com";
		const password = "secret-password";
		const enroller = createAuthClient(local.authUrl);
		await enroller.signUp.email({ email, password, name: "Supabase" });
		const enabled = await enroller.twoFactor.enable({ password });
		const totpURI =
			enabled.data && "totpURI" in enabled.data
				? enabled.data.totpURI
				: "";
		await enroller.twoFactor.verifyTotp({ code: await totpCode(totpURI) });
		await enroller.signOut();
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();

		const auth = createAuthClient(local.authUrl, {
			adapter: SupabaseAuthAdapter(),
		});
		const events = recordAuthEvents();
		const { error } = await auth.signInWithPassword({ email, password });
		expect(isTwoFactorChallengeError(error)).toBe(true);

		const verified = await auth
			.getBetterAuthInstance()
			.twoFactor.verifyTotp({ code: await totpCode(totpURI) });
		expect(verified.error).toBeNull();
		const { data } = await auth.getSession();

		expect(data.session?.user.email).toBe(email);
		expect(events.map((event) => event.trigger)).toEqual(["SIGNED_IN"]);
		expect(events[0]?.sessionData).toMatchObject({ user: { email } });
	});
});
