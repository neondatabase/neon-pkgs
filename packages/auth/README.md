# @neon/auth

[![npm version](https://img.shields.io/npm/v/@neon/auth.svg)](https://www.npmjs.com/package/@neon/auth)
[![npm downloads](https://img.shields.io/npm/dm/@neon/auth.svg)](https://www.npmjs.com/package/@neon/auth)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0%2B-blue.svg)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/npm/l/@neon/auth.svg)](https://github.com/neondatabase/neon-pkgs/blob/main/LICENSE)

Authentication adapters for Neon Auth, supporting multiple auth providers.

## Overview

`@neon/auth` provides authentication for applications using Neon Auth. By default, it uses the Better Auth API, with optional adapters for different API styles:

- **Default** - Better Auth API (`signIn.email`, `signUp.email`, etc.)
- **SupabaseAuthAdapter** - Supabase-compatible API for migrations (`signInWithPassword`, `signUp`, etc.)
- **BetterAuthReactAdapter** - Better Auth with React hooks (`useSession`)

This package is designed to work seamlessly with Neon's authentication infrastructure while providing:

- **Simple default API** - Works out of the box with Better Auth patterns
- **Optional adapters** - Switch API styles for migrations or preferences
- **Anonymous access** - Optional RLS-based data access for unauthenticated users
- **Performance optimizations** - Session caching and request deduplication
- **TypeScript support** - Fully typed with strict type checking

## Why @neon/auth?

### vs. better-auth/client

`@neon/auth` is a wrapper around Better Auth that provides:

**API Flexibility:**
- Multiple adapters (Supabase-compatible, React hooks, vanilla)
- Restricted options to match Neon Auth capabilities

**Neon Auth Integration:**
- Automatic `token_verifier` on OAuth callback
- Pre-configured plugins for Neon Auth
- Automatic JWT extraction from sessions
- Popup-based OAuth flow for iframes

**Built-in Enhancements:**
- Session caching (60s TTL)
- Request deduplication
- Event system
- Cross-tab sync
- Token refresh detection

If you're not using Neon Auth, you should probably use `better-auth/client` directly for more flexibility.

## Installation

```bash
npm install @neon/auth
# or
bun add @neon/auth
```

## Usage

### Basic Usage (Default)

The `createAuthClient` factory function creates an auth client. By default, it uses the Better Auth API:

```typescript
import { createAuthClient } from '@neon/auth';

const auth = createAuthClient('https://your-auth-server.com');

// Sign up
await auth.signUp.email({
  email: 'user@example.com',
  password: 'secure-password',
  name: 'John Doe',
});

// Sign in
await auth.signIn.email({
  email: 'user@example.com',
  password: 'secure-password',
});

// Get session
const { data } = await auth.getSession(); // { session, user }, or null when signed out

// Sign out
await auth.signOut();
```

### OAuth Authentication

```typescript
import { createAuthClient } from '@neon/auth';

const auth = createAuthClient('https://your-auth-server.com');

await auth.signIn.social({
  provider: 'google',
  callbackURL: '/dashboard',
});
```

### Two-factor authentication

Configure where challenged sign-ins should go, then use the typed `twoFactor`
methods to enroll and verify users:

```typescript
import { createAuthClient } from '@neon/auth';
import { BetterAuthVanillaAdapter } from '@neon/auth/vanilla/adapters';

const auth = createAuthClient('https://your-auth-server.com', {
  adapter: BetterAuthVanillaAdapter({
    twoFactor: {
      onTwoFactorRedirect: ({ twoFactorMethods }) => {
        window.location.assign(`/two-factor?methods=${twoFactorMethods?.join(',') ?? ''}`);
      },
    },
  }),
});

const signIn = await auth.signIn.email({
  email: 'user@example.com',
  password: 'secure-password',
});
if (signIn.data?.twoFactorRedirect) {
  // Show the challenge UI for one of signIn.data.twoFactorMethods.
}

// Enroll TOTP while signed in.
const { data } = await auth.twoFactor.enable({ password: 'secure-password' });
await auth.twoFactor.verifyTotp({ code: '123456' });

// Or enable email OTP without TOTP enrollment.
await auth.twoFactor.enable({ password: 'secure-password', method: 'otp' });

// Complete a challenged sign-in with TOTP, email OTP, or a backup code.
await auth.twoFactor.verifyTotp({ code: '123456', trustDevice: true });
```

The namespace also exposes `getTotpUri`, `sendOtp`, `verifyOtp`,
`verifyBackupCode`, `generateBackupCodes`, and `disable`. The server helpers
returned by `createNeonAuth()` and `createAuthServer()` expose the same methods
for server actions.

## Using Adapters

You can optionally specify an adapter to change the API style. This is useful for migrations or if you prefer a different API.

### SupabaseAuthAdapter - Supabase-compatible API

Use this adapter if you're migrating from Supabase or prefer the Supabase API style:

```typescript
import { createAuthClient, isTwoFactorChallengeError } from '@neon/auth';
import { SupabaseAuthAdapter } from '@neon/auth/vanilla/adapters';

const auth = createAuthClient('https://your-auth-server.com', {
  adapter: SupabaseAuthAdapter(),
});

// Supabase-compatible methods
await auth.signUp({
  email: 'user@example.com',
  password: 'secure-password',
  options: {
    data: { name: 'John Doe' },
  },
});

const { error } = await auth.signInWithPassword({
  email: 'user@example.com',
  password: 'secure-password',
});

// With two-factor authentication enabled, sign-in returns a challenge error.
// Complete it with the underlying Better Auth client.
if (isTwoFactorChallengeError(error)) {
  const twoFactor = auth.getBetterAuthInstance().twoFactor;
  await twoFactor.verifyTotp({ code: '123456' }); // or sendOtp() + verifyOtp(), or verifyBackupCode()
}

const { data: session } = await auth.getSession();
await auth.signOut();

// OAuth with Supabase-style API
await auth.signInWithOAuth({
  provider: 'google',
  options: {
    redirectTo: '/dashboard',
  },
});
```

### BetterAuthReactAdapter - React Hooks Support

Use this adapter in React applications to get access to hooks like `useSession`:

```typescript
import { createAuthClient } from '@neon/auth';
import { BetterAuthReactAdapter } from '@neon/auth/react/adapters';

const auth = createAuthClient('https://your-auth-server.com', {
  adapter: BetterAuthReactAdapter(),
});

// Same API as default
await auth.signIn.email({
  email: 'user@example.com',
  password: 'secure-password',
});

// Plus React hooks
function MyComponent() {
  const session = auth.useSession();

  if (session.isPending) return <div>Loading...</div>;
  if (!session.data) return <div>Not logged in</div>;

  return <div>Hello, {session.data.user.name}</div>;
}
```

## OAuth provider (MCP)

A Neon Auth project can act as an OAuth 2.1 provider, for example to let MCP clients sign in your users. The provider's login and consent pages are pages of your app, and the client exposes the `oauth2` namespace for them; no configuration is needed:

```typescript
import { createAuthClient } from '@neon/auth';

export const auth = createAuthClient('https://your-auth-server.com');
```

When the page URL carries the signed `sig` and `ba_param` query parameters that the provider appended on redirect, the client adds them as `oauth_query` to every non-GET request, so a sign-in on the login page resumes the authorization. Without those parameters requests are unchanged.

A login page resumes the authorization in two cases: the user signs in on it, or the user is already signed in. On every load, including the redirect back from a social sign-in, call `getSession()` to check the sign-in and then `oauth2.continue({ selected: true })` (use the same path for the login page URL configured for the OAuth provider in Neon Auth and the middleware's `loginUrl`), which navigates to the consent page or back to the client app. Skip it when `prompt` contains `login` or `create`, which ask the user to sign in again. A 400 from `continue` means the link has expired; show a message instead of the form. After `signIn.email`, skip your own redirect when `data.redirect` is true: the SDK is already navigating. See the [login page example](./NEXT-JS.md#oauth-provider-mcp) in the Next.js guide; the same component works in a Vite SPA.

A consent page reads the client from the URL and answers with `oauth2.consent`:

```tsx
'use client';
import { useEffect, useState } from 'react';
import type { AuthHttpError } from '@neon/auth';
import { auth } from '@/lib/auth/client';

// A failed OAuth request throws an error whose `oauthError` is the RFC 6749 `error` code (for example
// `invalid_grant`) and `oauthErrorDescription` is the server's `error_description`. The description is meant
// for developers, so log it and show your own text chosen from the code.
function messageFor(e: unknown): string {
  const { oauthError, oauthErrorDescription } = (e ?? {}) as Partial<AuthHttpError>;
  if (oauthErrorDescription) console.error(oauthError, oauthErrorDescription);
  return oauthError === 'invalid_grant'
    ? 'This request has expired. Go back to the app and start again.'
    : 'This request could not be completed. Go back to the app and try again.';
}

export default function ConsentPage() {
  const [scope, setScope] = useState<string | null>(null);
  const [client, setClient] = useState<{ client_name?: string; logo_uri?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Read the query in an effect: the page also renders on the server, where `window` is undefined.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setScope(params.get('scope'));
    auth.oauth2
      .publicClient({ query: { client_id: params.get('client_id') ?? '' } })
      .then(({ data }) => setClient(data))
      .catch((e: unknown) => setError(messageFor(e)));
  }, []);

  const answer = (accept: boolean) =>
    auth.oauth2
      .consent({ accept })
      .catch((e: unknown) => setError(messageFor(e)));

  if (error) return <p role="alert">{error}</p>;

  return (
    <div>
      <p>{client?.client_name ?? 'An application'} wants to access: {scope}</p>
      <button onClick={() => answer(true)}>Allow</button>
      <button onClick={() => answer(false)}>Deny</button>
    </div>
  );
}
```

`oauth2.consent()` navigates the browser itself: it returns `{ redirect: true, url }`, and better-auth's default redirect fetch plugin sets `window.location.href`, so the page does not need to follow it. Pass `scope` (a space-separated subset of the requested scopes) to grant less than was requested; without it every requested scope is granted. Both `publicClient` and `consent` need a signed-in user.

Send `Content-Security-Policy: frame-ancestors 'none'` as a response header on the login and consent pages so they cannot be framed (browsers ignore `frame-ancestors` in a `<meta>` tag), and never build consent URLs yourself: the provider redirects with a signed query that `oauth2.consent()` forwards as it is.

The browser client's `oauth2.*` mirrors the full plugin. Neon mounts these endpoints:

| Group | Endpoints | In `createNeonAuth()` | Notes |
| --- | --- | --- | --- |
| Login and consent actions | `consent`, `continue`, `publicClient`, `publicClientPrelogin` | Yes | Drive your login and consent pages. |
| The user's own grants | `getConsent`, `getConsents`, `updateConsent`, `deleteConsent` | Yes | Let a signed-in user review and revoke what they granted. |
| Client management | `create-client`, `get-client`, `get-clients`, `update-client`, `delete-client`, `client/rotate-secret`, `client/rotate-keys` | No | Neon rejects these for end users with 401; manage clients through the Neon Console or API. |
| OAuth protocol | `authorize`, `token`, `introspect`, `revoke`, `userinfo`, `register` | No | Use client credentials or bearer tokens with form bodies or redirects. Relying parties and MCP servers should use `@neon/oauth`. |
| RP-initiated logout | `end-session`, `end-session/confirm` | No | Browser redirect flow. |

`createNeonAuth()` and `createAuthServer()` expose only the first two groups. A server-side consent example is not documented, because `oauth_query` has to be the signed query the provider redirected with and is only built automatically in the browser.

## Anonymous Access

`getAnonymousToken()` returns a JWT for visitors who are not signed in. Use the token of the session when there is one:

```typescript
import { createAuthClient } from '@neon/auth';

const auth = createAuthClient('https://your-auth-server.com');

const { data: session } = await auth.getSession();
const token = session?.session.token ?? (await auth.getAnonymousToken()).data?.token;
```

The Data API runs a request with the anonymous token as the Postgres role `anonymous`, so visitors read only what your grants and RLS policies give that role.

With `SupabaseAuthAdapter`, `await auth.getJWTToken(true)` does the same in one call. `createClient` from [`@neon/neon-js`](../neon-js#anonymous-access) sends the right token with every request when you set `auth.allowAnonymous`.

## API Reference

### createAuthClient(url, config?)

Factory function to create an auth client.

**Parameters:**
- `url` - The auth service URL (required)
- `config.adapter` - Optional adapter factory function (e.g., `SupabaseAuthAdapter()`)

**Returns:** The adapter's public API (varies by adapter type)

### Default API (Better Auth)

- `signIn.email(credentials)` - Sign in with email
- `signIn.social(options)` - Sign in with OAuth
- `signUp.email(credentials)` - Create new user
- `signOut()` - Sign out current user
- `getSession()` - Get current session
- `getAnonymousToken()` - Get a JWT for a visitor who is not signed in

### SupabaseAuthAdapter API

Provides a Supabase-compatible API:

- `signUp(credentials)` - Create a new user
- `signInWithPassword(credentials)` - Sign in with email/password
- `signInWithOAuth(options)` - Sign in with OAuth provider
- `signOut()` - Sign out current user
- `getSession()` - Get current session
- `getUser()` - Get current user
- `getJWTToken(allowAnonymous)` - Get the JWT of the session. Without a session, returns an anonymous JWT for `true` and `null` for `false`
- `updateUser(attributes)` - Update user metadata
- `getUserIdentities()` - Get linked OAuth identities
- `linkIdentity(credentials)` - Link OAuth provider
- `unlinkIdentity(identity)` - Unlink OAuth provider
- `resetPasswordForEmail(email, options)` - Send password reset
- `onAuthStateChange(callback)` - Listen to auth state changes

### BetterAuthReactAdapter API

Same as default API, plus:

- `useSession()` - React hook for session state

## Performance Features

### Session Caching

Sessions are cached in memory with intelligent TTL management:
- 60-second default cache TTL
- Automatic expiration based on JWT `exp` claim
- Lazy expiration checking on reads
- Synchronous cache clearing on sign-out

### Request Deduplication

Multiple concurrent `getSession()` calls are automatically deduplicated:
- Single network request for concurrent calls
- 10x faster cold starts (10 concurrent calls: ~2000ms → ~200ms)
- Reduces server load by N-1 for N concurrent calls

## Environment Compatibility

- Node.js 14+
- Browser (all modern browsers)
- Edge Runtime (Vercel, Cloudflare Workers, etc.)
- Bun

## Next.js Integration

For Next.js projects, this package provides built-in integration via `@neon/auth/next`. 
See the [Next.js Setup Guide](./NEXT-JS.md) for comprehensive documentation including:

- Setting up auth server instance with `createNeonAuth()` for handler, middleware and api methods  
- Client-side auth with `createAuthClient()` for client components
- Setting up Better Auth UI 1.7 (`AuthProvider`, `<Auth>`, `<Settings>`) with the shadcn CLI
- Protecting routes with `auth.middleware({ loginUrl, publicRoutes, basePath })`
- Using `authClient.useSession()` hook in client components

## Server toolkit (for framework adapter authors)

> **Stability: beta.** Minor versions may include breaking changes with migration
> notes in the package CHANGELOG. Pin your peer dependency accordingly.

`@neon/auth/server` exposes the framework-agnostic primitives that the
bundled `@neon/auth/next/server` adapter is built on. Use it to build
adapters for additional server frameworks (Hono, Remix, SolidStart, Express,
Fastify, ...) without forking the package.

```typescript
import {
  createAuthServer,
  handleAuthProxyRequest,
  processAuthMiddleware,
  validateCookieConfig,
  resolveNeonAuthLogging,
  DEFAULT_AUTH_SKIP_ROUTES,
  type RequestContext,
  type NeonAuthConfig,
  type MiddlewareResult,
} from '@neon/auth/server';
```

The toolkit is **Web Standards only** — it consumes `Request`/`Response` and
exposes a small `RequestContext` interface that adapter authors implement for
their framework's cookie/header APIs. The bundled Next.js adapter is the
reference implementation; see [`BUILDING-AN-ADAPTER.md`](./BUILDING-AN-ADAPTER.md)
for a walkthrough.

### Effect

`@neon/auth/effect` adds Neon Auth to an [Effect](https://effect.website) `HttpApi`. It needs `effect` 4.1 or later, an optional peer.

```typescript
import { Auth, Authenticated, CurrentUser } from '@neon/auth/effect';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

const api = HttpApi.make('app').add(
  HttpApiGroup.make('me')
    .add(HttpApiEndpoint.get('email', '/me', { success: Schema.String }))
    .middleware(Authenticated)
);

const me = HttpApiBuilder.group(api, 'me', (handlers) =>
  handlers.handle('email', () => Effect.map(CurrentUser, (user) => user.email))
);

const app = Layer.merge(HttpApiBuilder.layer(api).pipe(Layer.provide(me)), Auth.routes).pipe(
  Layer.provide(Auth.layer({ origins: ['https://app.example.com'] })),
  Layer.provide(HttpServer.layerServices)
);

export const { handler } = HttpRouter.toWebHandler(app);
```

| Export | What it does |
| --- | --- |
| `Authenticated` | Middleware for endpoints that need a user. Answers 401 without one, 403 for a write from an origin that is not allowed, 412 for another user, and 503 when Neon Auth cannot be reached |
| `CurrentUser` | The user in a handler: `id`, `email`, `name` and `emailVerified`, which is missing when a bearer token does not carry it |
| `WrongUser` | The error that answers 412 |
| `Auth.layer({ origins })` | Backs `Authenticated` with the session cookie. Reads `NEON_AUTH_BASE_URL` and `NEON_AUTH_COOKIE_SECRET` |
| `Auth.routes` | Serves the Neon Auth API under `/api/auth`, with `Cache-Control: no-store` |
| `Authenticated.layerToken` | Backs `Authenticated` with a bearer token. Reads `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL` |

Anyone can sign up with an email that is not theirs, so check that `emailVerified` is `true` before you use `email` for access, such as an invitation.

`origins` lists the exact origins whose pages may write with the session cookie. Any other `POST`, `PUT`, `PATCH` or `DELETE` answers 403 and logs the origin, so include the one you develop on. When a page is on a different origin than the API, merge CORS headers into `app` as well:

```typescript
HttpRouter.cors({
  allowedOrigins: origins,
  credentials: true,
});
```

The page and the API have to be on the same site, such as `app.example.com` and `api.example.com`, because browsers keep the cookie from other sites.

The browser sends the cookie only to the host of the API. Other Functions accept a token instead. The page gets one from `GET /api/auth/token`, sends it as `Authorization: Bearer <token>`, and asks again when it expires after 15 minutes.

A request can carry the ID of the user it was made for in `x-expected-user-id`. It answers 412 with `{ "_tag": "WrongUser" }` when somebody else is signed in, for example through a second tab.

## UI Components

Pre-built sign-in, sign-up, settings, and user menu components come from [Better Auth UI](https://better-auth-ui.com) 1.7: `@better-auth-ui/core` and `@better-auth-ui/react` provide the data layer, and `npx shadcn add` copies the components into your app. `@neon/auth` works with them directly: pass `createAuthClient()` as `authClient`, with no adapter. The deprecated `@neondatabase/auth-ui` is not needed.

```bash
npm i @neon/auth @better-auth-ui/core @better-auth-ui/react @tanstack/react-query
npx shadcn@latest init
npx shadcn@latest add @better-auth-ui/auth @better-auth-ui/settings @better-auth-ui/user-button
npm i better-auth@~1.7.31
```

Run the last command after your final `shadcn add`: the registry items list a bare `better-auth`, which installs the npm `latest` tag (which can be a pre-release) as a second copy. Don't add `overrides` or exact pins, and don't call `betterAuth()`: Neon hosts the auth server.

For Next.js, follow the [Next.js Setup Guide](./NEXT-JS.md#5-set-up-the-auth-provider) for the provider, the `/auth/[path]` and `/settings/[path]` pages, and route protection.

For React with Vite there is no server middleware, so:

- Create the client with `createAuthClient(import.meta.env.VITE_NEON_AUTH_URL)` from `@neon/auth` and pass it to `AuthProvider` as `authClient`.
- Pass `Link` from your router (for example TanStack Router or React Router) and a `navigate={({ to, replace }) => ...}` that runs `getSafeRedirectTo(to, window.location.origin)` from `@better-auth-ui/core` and maps a result starting with `//` to `"/"` before it calls your router. Render `<Toaster />` once.
- In the copied `components/auth/auth-redirect.tsx`, change `window.location.replace(action.to)` to `window.location.replace(action.to.startsWith("//") ? "/" : action.to)`. Both checks work around `@better-auth-ui/core` 1.7.30 returning protocol-relative paths such as `//example.com` for some crafted `?redirectTo=` values, and can go once Better Auth UI fixes `getSafeRedirectTo`.
- Guard protected routes with a session check, such as a router loader that calls `authClient.getSession()` and redirects to `/auth/sign-in` when there is no user.
- Add `http://localhost:5173` and your production origin as trusted origins for the Neon Auth branch first.

For the provider props and redirect validation, see the [UI components reference](https://neon.com/docs/auth/reference/ui-components).

## Related Packages

- [`@neondatabase/neon-js`](https://github.com/neondatabase/neon-js/tree/main/packages/neon-js) - Legacy all-in-one SDK built on the `@neondatabase/*` packages (it does not use `@neon/auth`)
- [`@neon/postgrest-js`](../postgrest-js) - PostgREST client without auth

## Resources

- [Neon Auth Documentation](https://neon.com/docs/neon-auth)
- [Better Auth Documentation](https://www.better-auth.com/docs)

## Support

- [GitHub Issues](https://github.com/neondatabase/neon-pkgs/issues)
- [Neon Community Discord](https://discord.gg/H24eC2UN)

## License

Apache-2.0
