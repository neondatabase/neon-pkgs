---
"@neon/auth": patch
---

Fix `auth.verifyEmail` and `auth.magicLink.verify` in server functions when they get a `callbackURL`. They now return the same result as without one: a valid token succeeds and sets the session cookie, and an invalid or expired one returns its error. The same applies to `authClient.verifyEmail` and `authClient.magicLink.verify` in Node.js.
