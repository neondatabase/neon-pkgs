// Compiled against the built declarations (`@neon/auth` resolves to
// `dist` through the package `exports`), so a type that only works from `src`
// is caught. Requires `pnpm build` first.

import { createAuthClient } from "@neon/auth";
import { createAuthServer } from "@neon/auth/server";
import { expectTypeOf } from "vitest";

// Resolve the {data, error} payload of a Better Auth method instantiated with { throw: false }.
type Payload<F extends (...a: never[]) => unknown> =
	Awaited<ReturnType<F>> extends { data: infer D } ? D : unknown;

const client = createAuthClient("https://auth.example.com");
expectTypeOf(client.oauth2).not.toBeAny();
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

client.oauth2.consent({ accept: true });
client.oauth2.continue({ selected: true });
client.oauth2.publicClient({ query: { client_id: "client-id" } });

const server = createAuthServer({
	baseUrl: "https://auth.example.com",
	context: () => {
		throw new Error("type-only");
	},
	cookieSecret: "x".repeat(32),
});
expectTypeOf(server.oauth2).not.toBeAny();
expectTypeOf(server.oauth2).toHaveProperty("consent");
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
expectTypeOf(server.oauth2).toHaveProperty("continue");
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
expectTypeOf(server.oauth2).toHaveProperty("publicClientPrelogin");
expectTypeOf(server.oauth2.publicClientPrelogin).returns.not.toBeAny();
expectTypeOf(server.oauth2.publicClientPrelogin).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.publicClientPrelogin<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.publicClientPrelogin<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<
		Payload<typeof server.oauth2.publicClientPrelogin<{ throw: false }>>
	>
>().not.toBeNever();
expectTypeOf(() =>
	server.oauth2.publicClientPrelogin({
		client_id: "client-id",
		oauth_query: "sig=signature",
	}),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.publicClientPrelogin({
		client_id: "client-id",
		oauth_query: "sig=signature",
	}),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2).toHaveProperty("updateConsent");
expectTypeOf(server.oauth2.updateConsent).returns.not.toBeAny();
expectTypeOf(server.oauth2.updateConsent).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.updateConsent<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.updateConsent<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.updateConsent<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	server.oauth2.updateConsent({ id: "consent-id", update: { scopes: [] } }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.updateConsent({ id: "consent-id", update: { scopes: [] } }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2).toHaveProperty("deleteConsent");
expectTypeOf(server.oauth2.deleteConsent).returns.not.toBeAny();
expectTypeOf(server.oauth2.deleteConsent).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.deleteConsent<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.deleteConsent<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.deleteConsent<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	server.oauth2.deleteConsent({ id: "consent-id" }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.deleteConsent({ id: "consent-id" }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2).toHaveProperty("publicClient");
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
expectTypeOf(server.oauth2).toHaveProperty("getConsent");
expectTypeOf(server.oauth2.getConsent).returns.not.toBeAny();
expectTypeOf(server.oauth2.getConsent).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.getConsent<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.getConsent<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.getConsent<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() =>
	server.oauth2.getConsent({ query: { id: "consent-id" } }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.getConsent({ query: { id: "consent-id" } }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2).toHaveProperty("getConsents");
expectTypeOf(server.oauth2.getConsents).returns.not.toBeAny();
expectTypeOf(server.oauth2.getConsents).returns.not.toBeUnknown();
expectTypeOf<
	Payload<typeof server.oauth2.getConsents<{ throw: false }>>
>().not.toBeAny();
expectTypeOf<
	Payload<typeof server.oauth2.getConsents<{ throw: false }>>
>().not.toBeUnknown();
expectTypeOf<
	NonNullable<Payload<typeof server.oauth2.getConsents<{ throw: false }>>>
>().not.toBeNever();
expectTypeOf(() => server.oauth2.getConsents()).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	server.oauth2.getConsents(),
).returns.resolves.not.toBeUnknown();
expectTypeOf(server.oauth2).not.toHaveProperty("token");
