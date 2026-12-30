// Compiled against the built declarations (`@neon/auth/next` resolves to
// `dist` through the package `exports`), so a type that only works from `src`
// is caught. Requires `pnpm build` first.

import { createAuthClient } from "@neon/auth/next";
import { createNeonAuth } from "@neon/auth/next/server";
import { expectTypeOf } from "vitest";

// Resolve the {data, error} payload of a Better Auth method instantiated with { throw: false }.
type Payload<F extends (...a: never[]) => unknown> =
	Awaited<ReturnType<F>> extends { data: infer D } ? D : unknown;

const client = createAuthClient();
expectTypeOf(client.signIn.emailOtp).not.toBeAny();
expectTypeOf(client.signIn.emailOtp).returns.not.toBeAny();
expectTypeOf(client.signIn.emailOtp).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof client.signIn.emailOtp<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof client.signIn.emailOtp<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof client.signIn.emailOtp<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf<
	NonNullable<Payload<typeof client.signIn.emailOtp<{ throw: false }>>>
>().toHaveProperty("user");
expectTypeOf(() =>
	client.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	client.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(client.emailOtp.sendVerificationOtp).not.toBeAny();
expectTypeOf(client.emailOtp.sendVerificationOtp).returns.not.toBeAny();
expectTypeOf(client.emailOtp.sendVerificationOtp).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof client.emailOtp.sendVerificationOtp<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof client.emailOtp.sendVerificationOtp<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<
		Payload<typeof client.emailOtp.sendVerificationOtp<{ throw: false }>>
	>
>().not.toBeNever();
expectTypeOf<
	NonNullable<
		Payload<typeof client.emailOtp.sendVerificationOtp<{ throw: false }>>
	>
>().toHaveProperty("success");
expectTypeOf(() =>
	client.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	client.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeUnknown();
client.signIn.emailOtp({ email: "user@example.com", otp: "123456" });
client.emailOtp.sendVerificationOtp({
	email: "user@example.com",
	type: "sign-in",
});
expectTypeOf(client.oauth2.continue).not.toBeAny();
expectTypeOf(client.oauth2.continue).returns.not.toBeAny();
expectTypeOf(client.oauth2.continue).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof client.oauth2.continue<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof client.oauth2.continue<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof client.oauth2.continue<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	client.oauth2.continue({ selected: true }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	client.oauth2.continue({ selected: true }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(client.oauth2.publicClient).not.toBeAny();
expectTypeOf(client.oauth2.publicClient).returns.not.toBeAny();
expectTypeOf(client.oauth2.publicClient).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof client.oauth2.publicClient<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof client.oauth2.publicClient<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof client.oauth2.publicClient<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	client.oauth2.publicClient({ query: { client_id: "client-id" } }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	client.oauth2.publicClient({ query: { client_id: "client-id" } }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(client.oauth2.consent).not.toBeAny();
expectTypeOf(client.oauth2.consent).returns.not.toBeAny();
expectTypeOf(client.oauth2.consent).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof client.oauth2.consent<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof client.oauth2.consent<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof client.oauth2.consent<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf<
	NonNullable<Payload<typeof client.oauth2.consent<{ throw: false }>>>
>().toHaveProperty("redirect");
expectTypeOf(() =>
	client.oauth2.consent({ accept: true }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	client.oauth2.consent({ accept: true }),
).returns.resolves.not.toBeUnknown();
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
expectTypeOf(server.signIn.emailOtp).returns.not.toBeAny();
expectTypeOf(server.signIn.emailOtp).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.signIn.emailOtp<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.signIn.emailOtp<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.signIn.emailOtp<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf<
	NonNullable<Payload<typeof server.signIn.emailOtp<{ throw: false }>>>
>().toHaveProperty("user");
expectTypeOf(() =>
	server.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.emailOtp.sendVerificationOtp).not.toBeAny();
expectTypeOf(server.emailOtp.sendVerificationOtp).returns.not.toBeAny();
expectTypeOf(server.emailOtp.sendVerificationOtp).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.emailOtp.sendVerificationOtp<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.emailOtp.sendVerificationOtp<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<
		Payload<typeof server.emailOtp.sendVerificationOtp<{ throw: false }>>
	>
>().not.toBeNever();
expectTypeOf<
	NonNullable<
		Payload<typeof server.emailOtp.sendVerificationOtp<{ throw: false }>>
	>
>().toHaveProperty("success");
expectTypeOf(() =>
	server.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeUnknown();
server.signIn.emailOtp({ email: "user@example.com", otp: "123456" });
server.emailOtp.sendVerificationOtp({
	email: "user@example.com",
	type: "sign-in",
});
expectTypeOf(server.oauth2.continue).not.toBeAny();
expectTypeOf(server.oauth2.continue).returns.not.toBeAny();
expectTypeOf(server.oauth2.continue).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.continue<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.continue<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.continue<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	server.oauth2.continue({ selected: true }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.continue({ selected: true }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2.publicClient).not.toBeAny();
expectTypeOf(server.oauth2.publicClient).returns.not.toBeAny();
expectTypeOf(server.oauth2.publicClient).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.publicClient<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.publicClient<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.publicClient<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	server.oauth2.publicClient({ query: { client_id: "client-id" } }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.publicClient({ query: { client_id: "client-id" } }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2.consent).not.toBeAny();
expectTypeOf(server.oauth2.consent).returns.not.toBeAny();
expectTypeOf(server.oauth2.consent).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.consent<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.consent<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.consent<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.consent<{ throw: false }>>>
>().toHaveProperty("redirect");
expectTypeOf(() =>
	server.oauth2.consent({ accept: true }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.consent({ accept: true }),
).returns.resolves.not.toBeUnknown();
server.token().then(({ data }) => {
	expectTypeOf(data).toEqualTypeOf<{ token: string } | null>();
});
server.getSession();
server.signOut();
