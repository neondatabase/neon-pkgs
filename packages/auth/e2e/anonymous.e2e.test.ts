import { decodeJwt } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import { createAuthClient } from "../src/index";
import { SupabaseAuthAdapter } from "../src/vanilla/adapters";
import {
	authBaseUrl,
	installCookieFetch,
	TEST_PASSWORD,
	uniqueEmail,
} from "./helpers";

let jar: ReturnType<typeof installCookieFetch> | undefined;

afterEach(() => {
	jar?.restore();
});

describe("anonymous token", () => {
	test("the README example returns the anonymous token until a user signs in", async () => {
		jar = installCookieFetch();
		const auth = createAuthClient(authBaseUrl());
		const currentToken = async () => {
			const { data: session } = await auth.getSession();
			return (
				session?.session.token ??
				(await auth.getAnonymousToken()).data?.token
			);
		};

		expect(decodeJwt((await currentToken()) ?? "").role).toBe("anonymous");

		const signUp = await auth.signUp.email({
			email: uniqueEmail(),
			password: TEST_PASSWORD,
			name: "Anonymous",
		});
		expect(signUp.error).toBeNull();
		expect(decodeJwt((await currentToken()) ?? "").role).toBe(
			"authenticated",
		);
	});

	test("getJWTToken(true) of the Supabase adapter returns the anonymous token", async () => {
		jar = installCookieFetch();
		const auth = createAuthClient(authBaseUrl(), {
			adapter: SupabaseAuthAdapter(),
		});

		expect(await auth.getJWTToken(false)).toBeNull();
		expect(decodeJwt((await auth.getJWTToken(true)) ?? "").role).toBe(
			"anonymous",
		);
	});
});
