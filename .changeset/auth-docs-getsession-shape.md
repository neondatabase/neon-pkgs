---
"@neon/auth": patch
"@neon/neon-js": patch
---

Fix documentation snippets that destructured `{ session, user }` or assigned the whole `getSession()` result to `session`. It resolves to `{ data, error }`, so the examples now read `const { data } = await auth.getSession()`. The Next.js guide also notes that all required Neon Auth variables, including `NEON_AUTH_COOKIE_SECRET`, must be set at `next build`.
