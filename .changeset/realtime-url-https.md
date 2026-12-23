---
"neon": minor
"@neon/env": minor
"@neon/realtime": patch
---

`neon env pull`, `neon dev`, and `fetchEnv` return `NEON_REALTIME_URL` as `https://`, the same value Neon Functions get, instead of `wss://`. This release of `@neon/realtime` opens either form as `wss://`. With `@neon/realtime` 0.3.0 or earlier, an `https://` URL leaves the client in `connecting` in Chrome before 125, Firefox before 124, and Safari before 17.3: upgrade `@neon/realtime`, or change the scheme to `wss://`.
