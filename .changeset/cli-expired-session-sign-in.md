---
"neon": patch
---

When a stored sign-in can no longer be refreshed, commands run in a terminal sign you in again in the browser and then finish, instead of failing with `invalid_grant`. Coding agents and shells with no terminal get `Not signed in: profile "DEFAULT" holds a session that has expired` with the `neon login` and API key options, and CI gets `Cannot run interactive auth in CI` with the `NEON_API_KEY` option; both exit 1. `neon me` reports the expired session as signed out.
