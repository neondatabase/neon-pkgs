---
"@neon/auth": patch
---

Expose the OAuth `error` and `error_description` of a failed HTTP response as `oauthError` and `oauthErrorDescription` on the thrown error, and use them as its message when the body has no `message`.
