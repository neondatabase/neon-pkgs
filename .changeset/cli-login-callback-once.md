---
"neon": patch
---

`neon login`, and any command that starts a browser sign-in, no longer crashes when the browser requests the sign-in callback more than once. A rejected or denied sign-in now exits 1 with the OAuth error.
