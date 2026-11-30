---
"@neon/env": minor
"neon": patch
---

`NEON_REALTIME_SECRET` is optional. A branch whose Realtime secret is turned off answers 404 for it, and `fetchEnv`, `neon env pull` and `neon dev` now leave the variable out instead of failing. `parseEnv` no longer requires it, even when it is selected, and reads an empty value as absent. `NeonRealtimeEnv.secret` is now `string | undefined`: without it, pass `DATABASE_URL` to `createRealtime` as `databaseUrl`.
