---
"@neon/realtime": minor
---

Add transport-independent shared sealing helpers: `createQuerySealer` constructs
parent/subset envelopes for application transport, and `createQueryHandler`
dispatches validated envelopes against an authorized server query. The optional
`@neon/realtime/hono` adapter preserves demand and live-row types through Hono RPC.
