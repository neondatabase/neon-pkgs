---
"neon": patch
---

When a stored sign-in can no longer be refreshed, commands run in a terminal sign you in again in the browser and then finish, instead of failing with `invalid_grant`. In CI, coding agents, and shells with no terminal, the command exits 1 with `Not signed in: profile "DEFAULT" holds a session that has expired` and the `neon login`, API key, or `NEON_API_KEY` options. `neon me` reports the expired session as signed out.
