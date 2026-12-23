---
"neon": minor
"@neon/env": minor
"@neon/realtime": patch
---

`neon env pull` and `fetchEnv` return `NEON_REALTIME_URL` as `https://`, the same value Neon Functions get, instead of `wss://`. `@neon/realtime` connects over `wss://` for either form in every browser; upgrade it together with the CLI if you support browsers whose `WebSocket` rejects `https://`.
