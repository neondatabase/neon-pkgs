---
"@neon/realtime": patch
"@neon/realtime-react": patch
"@neon/realtime-tanstack": patch
"@neon/realtime-drizzle": patch
"@neon/realtime-kysely": patch
---

Docs: say where the Realtime endpoint URL and `db` come from. README examples use the endpoint URL instead of a `wss://live.neon.tech/...` placeholder and explain `db`, the `url` TSDoc notes that an `https:` URL is also accepted, and the `@neon/realtime` README lists its runtime dependencies.
