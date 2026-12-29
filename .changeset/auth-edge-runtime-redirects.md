---
"@neon/auth": patch
---

Security: requests to Neon Auth from servers, edge runtimes and workers no longer follow redirects. `createAuthClient()` now uses the browser `fetch` path only on a browser page, where `window` is the global object and has a `document`. Every other runtime, including Cloudflare Workers, Vercel Edge, web workers, Deno and React Native, returns a redirect to its caller instead of requesting the redirect target. The session lookup of the session cache does not follow redirects either.
