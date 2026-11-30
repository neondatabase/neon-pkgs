---
"@neon/env": minor
"neon": patch
---

`NEON_REALTIME_SECRET` is optional when it comes with Realtime. A branch whose Realtime secret is turned off answers 404 for it. `fetchEnv`, `parseEnv`, `neon env pull` (including `--service realtime`) and `neon dev` now leave the variable out there, instead of failing, and `NeonRealtimeEnv.secret` is optional. Selecting `NEON_REALTIME_SECRET` explicitly, in `keys` or with `neon env pull --env`, still requires it: the result types it as `string`, and a branch whose secret is off fails with a clear error. `neon realtime subscribe` no longer needs the secret.
