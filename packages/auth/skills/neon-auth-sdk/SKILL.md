---
name: neon-auth-sdk
description: Use when writing or fixing sign-up, sign-in, session or user code that imports @neon/auth, or when choosing between its entry points.
---

# @neon/auth

| Code | Import |
| --- | --- |
| Browser | `createAuthClient(url)` from `@neon/auth` |
| Browser, with the `useSession` hook | The same, with `{ adapter: BetterAuthReactAdapter() }` from `@neon/auth/react/adapters` |
| Next.js, client component | `createAuthClient()` from `@neon/auth/next`, without a URL |
| Next.js, server | `createNeonAuth()` from `@neon/auth/next/server` |
| Effect `HttpApi` | `@neon/auth/effect` |

Set up Next.js with [NEXT-JS.md](../../NEXT-JS.md), and everything else with the [README](../../README.md). Neon hosts the auth server, so an app never calls `betterAuth()`.

## Failed requests

The browser client throws, although the type of its result has an `error`. In this example, `./client` exports `createAuthClient(url)`, and `url` is `NEON_AUTH_BASE_URL`:

```ts
import { isAuthApiError } from "@neon/auth";
import { auth } from "./client";

export async function signIn(email: string, password: string) {
	try {
		const { data } = await auth.signIn.email({ email, password });
		return data?.user;
	} catch (error) {
		if (isAuthApiError(error) && error.code === "invalid_credentials") {
			return undefined;
		}
		throw error;
	}
}
```

- The functions of `createNeonAuth()` and the client with `SupabaseAuthAdapter()` from `@neon/auth/vanilla/adapters` return `{ data, error }` instead, so check `error` there.
- `code` is not the code from the Better Auth docs. The browser client has that one in `error.error.code` (type `AuthHttpError`): a sign-up with a known email has `validation_failed` and `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`.
