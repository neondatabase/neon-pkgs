---
"@neon/realtime": minor
"@neon/realtime-react": minor
"@neon/realtime-tanstack": minor
"@neon/realtime-drizzle": patch
"@neon/realtime-kysely": patch
---

Add optional automatic renewal to raw and materialized subscriptions. Supply an application-owned `sealer.seal` callback, then call `subscription.autoRenew()` to schedule renewal before expiry and retry temporary failures. Stopping renewal or closing the subscription cancels pending sealing work and ignores late results; manual `renew()` remains available.

React, TanStack DB and trusted server subscriptions now delegate scheduling to the shared subscription layer. React and TanStack keep their existing `refreshQuery` options and retain the newest sealed query across subscription restarts. Their minimum `@neon/realtime` peer version is now 0.3.0.

React and TanStack receive minor releases because they require the new core minor version. Existing installations that float on their previous minor can continue resolving the compatible older adapters.
