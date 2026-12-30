---
"@neon/auth": patch
---

Security: requests to Neon Auth from servers, edge runtimes and workers no longer follow redirects. `createAuthClient()` now uses the browser `fetch` path only on a browser page, where `window` is the global object and has a `document`. In Node.js, Bun, Deno, Cloudflare Workers, Vercel Edge and web workers, a redirect from Neon Auth now goes back to the caller and its target is not requested. The session lookup of the session cache does not follow redirects either.
