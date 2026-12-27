import { afterEach, describe, expect, test, vi } from "vitest";
import { BETTER_AUTH_METHODS_CACHE } from "../../core/better-auth-methods";
import { AuthApiError } from "./auth-interface";
import { SupabaseAuthAdapter } from "./supabase-adapter";

describe("SupabaseAuthAdapter two-factor challenges", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		BETTER_AUTH_METHODS_CACHE.clearSessionCache();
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
});
