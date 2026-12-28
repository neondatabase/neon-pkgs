// Compiled against the built declarations (`@neon/auth` resolves to
// `dist` through the package `exports`), so a type that only works from `src`
// is caught. Requires `pnpm build` first.

import { createAuthClient } from "@neon/auth";
import { BetterAuthReactAdapter } from "@neon/auth/react/adapters";
import { expectTypeOf } from "vitest";

const vanilla = createAuthClient("https://auth.example.com");
expectTypeOf(vanilla.signIn.emailOtp).not.toBeAny();
expectTypeOf(vanilla.signIn.emailOtp).returns.not.toBeAny();
expectTypeOf(vanilla.signIn.emailOtp).returns.not.toBeUnknown();
expectTypeOf(() =>
	vanilla.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	vanilla.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(vanilla.emailOtp.sendVerificationOtp).not.toBeAny();
expectTypeOf(vanilla.emailOtp.sendVerificationOtp).returns.not.toBeAny();
expectTypeOf(vanilla.emailOtp.sendVerificationOtp).returns.not.toBeUnknown();
expectTypeOf(() =>
	vanilla.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	vanilla.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeUnknown();
vanilla.signIn.emailOtp({ email: "user@example.com", otp: "123456" });
vanilla.emailOtp.sendVerificationOtp({
	email: "user@example.com",
	type: "sign-in",
});
vanilla.token().then(({ data }) => {
	expectTypeOf(data).toEqualTypeOf<{ token: string } | null>();
});
vanilla.getSession();
vanilla.signOut();

const react = createAuthClient("https://auth.example.com", {
	adapter: BetterAuthReactAdapter(),
});
expectTypeOf(react.signIn.emailOtp).not.toBeAny();
expectTypeOf(react.signIn.emailOtp).returns.not.toBeAny();
expectTypeOf(react.signIn.emailOtp).returns.not.toBeUnknown();
expectTypeOf(() =>
	react.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	react.signIn.emailOtp({ email: "user@example.com", otp: "123456" }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(react.emailOtp.sendVerificationOtp).not.toBeAny();
expectTypeOf(react.emailOtp.sendVerificationOtp).returns.not.toBeAny();
expectTypeOf(react.emailOtp.sendVerificationOtp).returns.not.toBeUnknown();
expectTypeOf(() =>
	react.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	react.emailOtp.sendVerificationOtp({
		email: "user@example.com",
		type: "sign-in",
	}),
).returns.resolves.not.toBeUnknown();
react.signIn.emailOtp({ email: "user@example.com", otp: "123456" });
react.emailOtp.sendVerificationOtp({
	email: "user@example.com",
	type: "sign-in",
});
expectTypeOf(react.oauth2.continue).not.toBeAny();
expectTypeOf(react.oauth2.continue).returns.not.toBeAny();
expectTypeOf(react.oauth2.continue).returns.not.toBeUnknown();
expectTypeOf(() =>
	react.oauth2.continue({ selected: true }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	react.oauth2.continue({ selected: true }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(react.oauth2.publicClient).not.toBeAny();
expectTypeOf(react.oauth2.publicClient).returns.not.toBeAny();
expectTypeOf(react.oauth2.publicClient).returns.not.toBeUnknown();
expectTypeOf(() =>
	react.oauth2.publicClient({ query: { client_id: "client-id" } }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	react.oauth2.publicClient({ query: { client_id: "client-id" } }),
).returns.resolves.not.toBeUnknown();
expectTypeOf(react.oauth2.consent).not.toBeAny();
expectTypeOf(react.oauth2.consent).returns.not.toBeAny();
expectTypeOf(react.oauth2.consent).returns.not.toBeUnknown();
expectTypeOf(() =>
	react.oauth2.consent({ accept: true }),
).returns.resolves.not.toBeAny();
expectTypeOf(() =>
	react.oauth2.consent({ accept: true }),
).returns.resolves.not.toBeUnknown();
react.token().then(({ data }) => {
	expectTypeOf(data).toEqualTypeOf<{ token: string } | null>();
});
react.getSession();
react.signOut();
