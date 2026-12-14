---
"@neon/sdk": minor
---

Switch a Postgres role between password and OIDC authentication with `postgres.roles.update`. Use `organizations.spendingLimit.set` with `spendingLimitEnabled: false` for notifications only, or `organizations.spendingLimit.disable()` to turn off suspension without changing the threshold; `spendingLimit.get()` now types `status`, `enforcement_status`, and `current_usage_cents`.
