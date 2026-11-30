---
"@neon/env": patch
"neon": patch
---

On a branch whose Realtime secret is turned off, `neon env pull`, `neon dev`, `neon realtime subscribe` and `after` hooks now leave `NEON_REALTIME_SECRET` out instead of failing, and `neon env pull` removes a stale copy from the env file. Naming it, as in `neon env pull --env NEON_REALTIME_SECRET`, still fails. `@neon/env` still requires the secret whenever Realtime is enabled, and its types don't change; `fetchEnv` now says clearly when the branch's secret is off. Apps on such a branch select their keys without the secret and seal with `DATABASE_URL`.
