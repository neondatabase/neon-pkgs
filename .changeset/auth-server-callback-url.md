---
"@neon/auth": patch
---

Fix `auth.verifyEmail` and `auth.magicLink.verify` in server functions when they get a `callbackURL`. A valid token now succeeds and keeps the session cookie, and an invalid or expired one returns its error. `callbackURL` does not navigate, so redirect the user yourself. The same applies to `authClient.verifyEmail` and `authClient.magicLink.verify` in Node.js.
