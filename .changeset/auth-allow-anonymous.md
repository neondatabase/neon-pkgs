---
"@neon/auth": minor
---

`createAuthClient` no longer accepts `allowAnonymous`, which never had an effect. An app that sets it gets a type error and otherwise behaves as before: remove the option, and call `auth.getAnonymousToken()` for the token of a visitor who is not signed in, or `auth.getJWTToken(true)` with `SupabaseAuthAdapter`. `createClient` from `@neon/neon-js` keeps `auth.allowAnonymous`, which works there.
