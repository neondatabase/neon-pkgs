---
"@neon/realtime": minor
"@neon/realtime-react": patch
"@neon/realtime-tanstack": patch
"@neon/realtime-drizzle": patch
"@neon/realtime-kysely": patch
---

Add optional automatic renewal to raw and materialized subscriptions. Supply an application-owned `sealer.seal` callback, then call `subscription.autoRenew()` to schedule renewal before expiry and retry temporary failures. Stopping renewal or closing the subscription cancels pending sealing work and ignores late results; manual `renew()` remains available.

React, TanStack DB and trusted server subscriptions now delegate scheduling to the shared subscription layer. React and TanStack keep their existing `refreshQuery` options and retain the newest sealed query across subscription restarts. Their minimum `@neon/realtime` peer version is now 0.3.0.
