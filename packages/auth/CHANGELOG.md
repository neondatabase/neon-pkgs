# @neon/auth

## 0.10.1

### Patch Changes

- 691897f: Security: requests to Neon Auth from servers, edge runtimes and workers no longer follow redirects. `createAuthClient()` now uses the browser `fetch` path only on a browser page, where `window` is the global object and has a `document`. In Node.js, Bun, Deno, Cloudflare Workers, Vercel Edge and web workers, a redirect from Neon Auth now goes back to the caller and its target is not requested. The session lookup of the session cache does not follow redirects either.
- Correct documentation examples: import the `@neon/auth` adapters from the paths that export them.
- a9483dc: Raise the Better Auth 1.7 patch-range floor to 1.7.31 to match the Neon Auth server.
  Consumers also get new Zod `^4.6.6` and better-call `~1.4.6` dependency floors.

## 0.10.0

### Minor Changes

- 3cf2480: Add `@neon/auth/effect`, which protects the endpoints of an Effect `HttpApi` with the Neon Auth session cookie or a bearer token. `effect` is an optional peer dependency.

### Patch Changes

- dfd30cb: Fix redirects from auth links that go through your app, such as email verification and password reset links under `/api/auth`. The browser now goes to the `callbackURL` and keeps the session cookie, instead of showing the wrong page or a 404. `authClient.verifyEmail` with a `callbackURL` on another origin now rejects unless that origin allows it with CORS; open the link instead or leave out `callbackURL`.
- 905a426: Fix `auth.verifyEmail` and `auth.magicLink.verify` in server functions when they get a `callbackURL`. A valid token now succeeds and keeps the session cookie, and an invalid or expired one returns its error. `callbackURL` does not navigate, so redirect the user yourself. The same applies to `authClient.verifyEmail` and `authClient.magicLink.verify` in Node.js.

## 0.9.0

### Minor Changes

- 51f49d1: `createNeonAuth()` and `createAuthServer()` now expose the phone number methods: `signIn.phoneNumber()`, `phoneNumber.sendOtp()`, `phoneNumber.verify()`, `phoneNumber.requestPasswordReset()` and `phoneNumber.resetPassword()`. `signIn.phoneNumber()` and `phoneNumber.verify()` set the session cookies the same way as `signIn.email()`. The phone number plugin must be enabled on the Neon Auth project.

### Patch Changes

- ca2d18e: Fix documentation snippets that destructured `{ session, user }` or assigned the whole `getSession()` result to `session`. It resolves to `{ data, error }`, so the examples now read `const { data } = await auth.getSession()`. The Next.js guide also notes that `NEON_AUTH_COOKIE_SECRET` must be set at `next build`.
- f71a438: `auth.getSession()` no longer logs `[neon-auth] Cookie validation error` when Next.js prerenders a route during `next build`. Next.js rejects `cookies()` and `headers()` while it prerenders, and that rejection now reaches Next.js unchanged, without the warning, so you don't need `await connection()` to keep the build output clean.
- 413a50c: Fix social account linking for apps that use the route handler without the middleware, and recover when a session verifier fails to redeem.

  - A `get-session` request that carries `neon_auth_session_verifier` now skips the session cache and goes upstream with its query string intact, so the server can redeem the verifier and commit the pending link. The cache answered from the existing session before, so the link never completed.
  - The browser client now strips the verifier from the page URL when a `get-session` redeems it or the server definitively rejects it. Only a successful `get-session` stripped it before. A rejected verifier left in the URL made every later `get-session` fail, so the app looked signed out. Rejection means a 4xx whose error code says the verifier is unknown, expired, used, or can't be redeemed from this browser (for example `VERIFICATION_NOT_FOUND`, `LINK_SESSION_NOT_FOUND`, `LINK_SESSION_MISMATCH`). Any other failure, such as a 5xx, 408, 425, 429 or a 401/403 without one of those codes, keeps the verifier so a retry can still redeem it. Other requests that carry the verifier, such as `/token`, never strip it.
  - When the server rejects the verifier during the middleware exchange on a page navigation, the middleware now redirects to the same URL without it, adding `?error=<code>` unless the URL already has an `error` param. Other failures leave the verifier in place for a retry. Requests to the auth API are no longer exchanged by the middleware: the route handler redeems the verifier and returns the upstream status and body, so a client `getSession()` still sees a rejection such as 400 `VERIFICATION_NOT_FOUND`.
  - Add a `basePath` middleware option (default `/api/auth`) for apps that mount the auth route handler elsewhere. The middleware skips authentication under it instead of `/api/auth`, and leaves session verifiers on requests under it to the route handler.

  **Upgrade step for custom mounts:** if you mount the auth route handler outside `/api/auth` and make it public through `publicRoutes`, also set `basePath` to that mount. For example, with the handler at `/identity` and `publicRoutes: ['/identity']`, add `basePath: '/identity'`. `publicRoutes` only skips authentication; it doesn't hand session verifiers to the route handler. Without `basePath`, a `getSession()` that carries a spent verifier and a challenge cookie used to return 400 `VERIFICATION_NOT_FOUND`, and now the middleware redirects it and it ends in a 200 with no session. The browser client must also use the same prefix: `createAuthClient()` from `@neon/auth/next` calls `/api/auth`, so use `createAuthClient(url, { adapter: BetterAuthReactAdapter() })` from `@neon/auth` with the full mount URL. See the custom-mount notes in the Next.js setup guide (`NEXT-JS.md`).

- f0e9828: On the OAuth provider routes (`/oauth2/token`, `/oauth2/consent` and the rest), expose the response's `error` and `error_description` as `oauthError` and `oauthErrorDescription` on the thrown error. Its `message` is `error_description`, else `error`, else the HTTP fallback, when the body has no `message`. `.code` stays derived from the HTTP status. Other routes are unchanged.
- 3436f19: Raise the Better Auth 1.7 patch-range floor to 1.7.16, matching the Neon Auth server while preserving dependency deduplication.
- a294337: `token()` now requests a fresh JWT from `/token` and resolves to `{ token }`. Before, after a `getSession()` call it resolved to the cached session (`{ session, user }`), so `data.token` was `undefined`.

## 0.8.2

### Patch Changes

- b45fa37: Document setting up Better Auth UI 1.7 (`@better-auth-ui/core` and `@better-auth-ui/react`, with components added through `npx shadcn add`) with `@neon/auth`, in place of the deprecated `@neondatabase/auth-ui`. The Next.js guide, README, and `llms.txt` now cover the provider, the auth and settings pages, and route protection with `publicRoutes`.

## 0.8.1

### Patch Changes

- d7fe270: `better-auth` is now a `~1.7.12` range instead of an exact pin, so apps that use `@better-auth-ui/*` resolve a single copy of `better-auth` without pins or overrides. The SDK still reports the bare floor version (`1.7.12`) to Neon Auth. `@better-auth/core` (`~1.7.12`), `@better-auth/utils` (`^0.5.0`) and `better-call` (`~1.4.4`) are declared as ranges so the `@better-auth/oauth-provider` peers resolve under strict-peer and Plug'n'Play installs while still deduping with `better-auth`'s own copies. Requires a Neon Auth server running `better-auth` 1.7.12 or later, so release only after that rollout. Adds `client/rotate-keys` to the recognised OAuth provider routes.
- cac2b65: Make `@neon/auth` work with Better Auth UI 1.7. Errors thrown for failed auth requests now also carry the raw Better Auth response as `error` (for example `error.error.code === "EMAIL_NOT_VERIFIED"`), so Better Auth UI shows localized messages and redirects to email verification; `error.error.status` carries the raw HTTP status, and `code` and `status` are unchanged. `auth.middleware()` now treats the Better Auth UI 1.7 auth views as public by default: `/auth/error`, `/auth/redirect`, `/auth/sign-out`, `/auth/accept-invitation`, and the password-reset, verify-email, magic-link, email-OTP, two-factor and phone-number views under `/auth`. If your app serves its own protected pages at any of these paths, they are now reachable while signed out. `/auth` itself and `/settings/*` stay protected. It also accepts a new `publicRoutes` option to make additional routes public; an empty, slash-only or non-`/`-prefixed entry throws when the middleware is created.

## 0.8.0

### Minor Changes

- 5c41869: Add `@neon/auth`, migrated from `neondatabase/neon-js` (previously published as `@neondatabase/auth`) — Supabase-compatible and Better Auth adapters for Neon Auth, with React, Next.js, and a framework-agnostic server toolkit (`@neon/auth/server`; see `BUILDING-AN-ADAPTER.md`). Versioning continues from the last `@neondatabase/auth` release.

  The deprecated `react/ui` / `ui/*` compatibility re-exports for `@neondatabase/auth-ui` and the `neon-auth-codemod` bin are not carried over onto the new package name — install and import from `@neondatabase/auth-ui` directly.

- 8ac70da: Upgrade `better-auth` to 1.7.6 and adopt its account contract. Requires a Neon Auth server running better-auth 1.7.x; against an older server `getUserIdentities`, `unlinkIdentity` and the server toolkit's account calls fail.

  - `accountId` now means the local account row id. `unlinkIdentity` sends only `{ accountId }`, and `getUserIdentities` queries `account-info` by the local id.
  - `getUserIdentities` returns identities with Supabase field semantics: `identity_id` is the local account row id, `id` is the provider-side account id, and `user_id` is the owning user's id. Previously `id` and `identity_id` were swapped and `user_id` held the account row id. `unlinkIdentity` now accepts an identity exactly as `getUserIdentities` returned it.
  - `getUserIdentities` skips `account-info` for email/password (`credential`) accounts. When `account-info` fails for a social account (for example a Google account linked through `signInWithIdToken` without an `access_token`), it logs a warning and returns that identity with basic data only. Social identities now populate `email`, `name`, `picture` and `email_verified` from the account-info `user` object.
  - Requests carry a `betterAuthVersion` field in `X-Neon-Client-Info`, read from the exact `better-auth` pin, and the server toolkit and proxy forward the header. `BETTER_AUTH_VERSION` is exported from `@neon/auth`.
  - `zod` moves to `^4.5.4`.

- 1d6b3b4: Add the Better Auth OAuth provider client plugin, for the login and consent pages of a Neon Auth project acting as an OAuth provider (for example, for MCP clients). Every client from `createAuthClient()` exposes `oauth2.*`, and `createNeonAuth()` and `createAuthServer()` expose the user actions Neon routes: `consent`, `continue`, `publicClient`, `publicClientPrelogin`, `getConsent`, `getConsents`, `updateConsent` and `deleteConsent`. Requests to `/oauth2/*` paths, including `/oauth2/token`, are no longer answered from the session cache.

### Patch Changes

- 3ffbb4e: Report which adapter is in use (`supabase`, `better-auth-vanilla`, or `better-auth-react`) in an `adapter` field of the `X-Neon-Client-Info` header, so Neon Auth can see how traffic splits across adapters. `@neon/neon-js` forwards the same value for the adapter passed to `createClient`.
- de8f883: Fix server toolkit endpoints that Neon Auth rejected. `revokeOtherSessions` and `emailOtp.resetPassword` now request `revoke-other-sessions` and `email-otp/reset-password` (they requested `revoke-all-sessions` and `email-otp/passcode`), and `jwks` requests `/.well-known/jwks.json`. `verifyEmail` now uses `GET` with the token in the query string, and `admin.listUserSessions` and `organization.checkSlug` now use `POST`, matching Better Auth.
- fb321df: Fix the server toolkit's `getAccessToken`, which sent a `GET` to a route Neon Auth serves as `POST`, so the request body was dropped. Also omit the `Max-Age` attribute from forwarded cookies when the upstream value is not numeric instead of emitting `Max-Age=NaN`.
- 05d2c05: Send the `X-Neon-Client-Info` header on the middleware's get-session lookup and OAuth verifier exchange, so Neon Auth attributes that traffic to `@neon/auth` instead of an unknown SDK. An inbound `X-Neon-Client-Info` value is preserved.
