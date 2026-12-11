---
"@neon/auth": patch
---

`auth.getSession()` no longer logs `[neon-auth] Cookie validation error` when Next.js prerenders a route during `next build`. Next.js rejects `cookies()` and `headers()` while it prerenders, and that rejection now reaches Next.js unchanged, without the warning, so you don't need `await connection()` to keep the build output clean.
