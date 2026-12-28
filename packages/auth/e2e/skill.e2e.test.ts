import { createAuthClient } from "@neon/auth";
import { expect, test } from "vitest";
import { SupabaseAuthAdapter } from "../src/vanilla/adapters";
import {
	authBaseUrl,
	installCookieFetch,
	TEST_PASSWORD,
	uniqueEmail,
} from "./helpers";
import { auth } from "./skill/client";
import { signIn } from "./skill/sign-in";

test("failed requests behave as the skill says", async () => {
	const jar = installCookieFetch();
	try {
		const email = uniqueEmail();
		const user = { email, password: TEST_PASSWORD, name: "Ana" };
		await auth.signUp.email(user);
		expect(await signIn(email, TEST_PASSWORD)).toMatchObject({ email });
		expect(await signIn(email, "wrong-password")).toBeUndefined();
		await expect(auth.signUp.email(user)).rejects.toMatchObject({
			code: "validation_failed",
			error: { code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" },
		});

		const supabase = createAuthClient(authBaseUrl(), {
			adapter: SupabaseAuthAdapter(),
		});
		const { error } = await supabase.signInWithPassword({
			email,
			password: "wrong-password",
		});
		expect(error).toMatchObject({ code: "invalid_credentials" });
	} finally {
		jar.restore();
	}
});
