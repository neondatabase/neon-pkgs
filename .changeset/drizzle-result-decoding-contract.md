---
"@neon/realtime-drizzle": patch
---

Document that Realtime does not execute Drizzle result decoders. Show matching
client parser configuration for number-mode bigint columns and Drizzle counts,
alongside precision-preserving bigint values and stringified TanStack keys.
Explain client-wide OID overrides, safe integer limits and SQL integer-cast
alternatives. Existing queries, parser defaults and adapter options are unchanged.
