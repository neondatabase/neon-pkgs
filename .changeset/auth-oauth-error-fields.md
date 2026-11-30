---
"@neon/auth": patch
---

On the OAuth provider routes (`/oauth2/token`, `/oauth2/consent` and the rest), expose the response's `error` and `error_description` as `oauthError` and `oauthErrorDescription` on the thrown error, and use them as its message when the body has no `message`. Other routes are unchanged.
