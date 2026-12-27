// Compiled against the built declarations (`@neon/auth/next` resolves to
// `dist` through the package `exports`), so a type that only works from `src`
// is caught. Requires `pnpm build` first.

import { createAuthClient } from "@neon/auth/next";
import { createNeonAuth } from "@neon/auth/next/server";
import { expectTypeOf } from "vitest";

const client = createAuthClient();
expectTypeOf(client.signIn.emailOtp).not.toBeAny();
expectTypeOf(client.emailOtp.sendVerificationOtp).not.toBeAny();
client.signIn.emailOtp({ email: "user@example.com", otp: "123456" });
client.emailOtp.sendVerificationOtp({
	email: "user@example.com",
	type: "sign-in",
});
expectTypeOf(client.oauth2.continue).not.toBeAny();
expectTypeOf(client.oauth2.publicClient).not.toBeAny();
expectTypeOf(client.oauth2.consent).not.toBeAny();
client.token().then(({ data }) => {
	expectTypeOf(data).toEqualTypeOf<{ token: string } | null>();
});
client.getSession();
client.signOut();

const server = createNeonAuth({
	baseUrl: "https://auth.example.com",
	cookies: { secret: "x".repeat(32) },
});
expectTypeOf(server.signIn.emailOtp).not.toBeAny();
expectTypeOf(server.emailOtp.sendVerificationOtp).not.toBeAny();
server.signIn.emailOtp({ email: "user@example.com", otp: "123456" });
server.emailOtp.sendVerificationOtp({
	email: "user@example.com",
	type: "sign-in",
});
expectTypeOf(server.oauth2.continue).not.toBeAny();
expectTypeOf(server.oauth2.publicClient).not.toBeAny();
expectTypeOf(server.oauth2.consent).not.toBeAny();
server.token().then(({ data }) => {
	expectTypeOf(data).toEqualTypeOf<{ token: string } | null>();
});
server.getSession();
server.signOut();
