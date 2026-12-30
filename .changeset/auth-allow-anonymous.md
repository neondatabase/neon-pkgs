---
"@neon/auth": minor
"@neon/neon-js": minor
---

`createAuthClient`, also from `@neon/neon-js/auth`, no longer accepts `allowAnonymous`, which never had an effect. An app that sets it gets a type error and otherwise behaves as before: remove the option, and call `auth.getAnonymousToken()` for the token of a visitor who is not signed in, or `auth.getJWTToken(true)` with `SupabaseAuthAdapter`. `createClient` from `@neon/neon-js` keeps `auth.allowAnonymous`, which works there.
