# @neon/neon-js

## 0.11.0

### Minor Changes

- `@neon/neon-js` re-exports `@neon/auth` and now pins `@neon/auth@0.9.0`, whose middleware leaves requests under the auth route handler's mount to the route handler instead of exchanging or redirecting them itself. Apps that mount the handler anywhere other than `/api/auth` must set the middleware's `basePath` option to that mount; `publicRoutes` alone only skips authentication and does not hand session verifiers to the handler. See the custom-mount notes in `@neon/auth`'s Next.js setup guide (`NEXT-JS.md`).

### Patch Changes

- ca2d18e: Fix documentation snippets that destructured `{ session, user }` or assigned the whole `getSession()` result to `session`. It resolves to `{ data, error }`, so the examples now read `const { data } = await auth.getSession()`. The Next.js guide also notes that `NEON_AUTH_COOKIE_SECRET` must be set at `next build`.
- Updated dependencies [ca2d18e]
- Updated dependencies [413a50c]
- Updated dependencies [f0e9828]
- Updated dependencies [51f49d1]
- Updated dependencies [3436f19]
  - @neon/auth@0.9.0

## 0.10.2

### Patch Changes

- Updated dependencies [b45fa37]
  - @neon/auth@0.8.2

## 0.10.1

### Patch Changes

- Updated dependencies [d7fe270]
- Updated dependencies [cac2b65]
  - @neon/auth@0.8.1

## 0.10.0

### Minor Changes

- 7567c2c: Add `@neon/neon-js`, migrated from `neondatabase/neon-js` (previously published as `@neondatabase/neon-js`) — a unified client combining Neon Auth and the Neon Data API. This first release publishes as `0.10.0`, one minor version above the last `@neondatabase/neon-js` release (`0.9.0-beta`).

  It depends on `@neon/auth` and `@neon/postgrest-js` only. Not carried over onto the new package name:

  - the `neon-js` CLI and `gen-types` command (`bin`, `./cli`) — type generation moves to the `neon` CLI;
  - the deprecated `auth/react/ui`, `auth/react/ui/server`, `ui/css` and `ui/tailwind` compatibility re-exports for `@neondatabase/auth-ui` — use `@better-auth-ui/react` or `@better-auth-ui/heroui` instead.

  The string-form `createClient(baseUrl, { auth: { adapter } })` overloads now accept the adapter builder (`BetterAuthVanillaAdapter()`, `BetterAuthReactAdapter()`) as documented; they previously required an adapter instance, so an explicit adapter could not be passed.

- af0a4be: `createClient` from `@neon/neon-js/supabase` now accepts the `SupabaseAuthAdapter` options (`fetchOptions`, `sessionOptions`, ...) on its `auth` config, in both the object and string forms, so a server can forward a request cookie with `auth: { url, fetchOptions: { headers: { Cookie } } }`.
- af0a4be: The Supabase-compatible client moves to its own subpath: import `createClient` from `@neon/neon-js/supabase`, which has `SupabaseAuthAdapter` built in (no `adapter` option). The main `createClient` no longer has Supabase overloads, and `SupabaseAuthAdapter`, `SupabaseAuthAdapterInstance` and `SupabaseAuthAdapterOptions` are no longer exported from `@neon/neon-js`; `SupabaseAuthAdapter` stays available from `@neon/neon-js/auth/vanilla/adapters`.

  ```diff
  - import { createClient, SupabaseAuthAdapter } from "@neon/neon-js";
  + import { createClient } from "@neon/neon-js/supabase";

    const client = createClient({
  -   auth: { adapter: SupabaseAuthAdapter(), url },
  +   auth: { url },
      dataApi: { url: dataApiUrl },
    });
  ```
