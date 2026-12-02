---
"@neon/auth": patch
---

On the OAuth provider routes (`/oauth2/token`, `/oauth2/consent` and the rest), expose the response's `error` and `error_description` as `oauthError` and `oauthErrorDescription` on the thrown error. Its `message` is `error_description`, else `error`, else the HTTP fallback, when the body has no `message`. `.code` stays derived from the HTTP status. Other routes are unchanged.
