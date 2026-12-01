---
"@neon/realtime": minor
"@neon/realtime-drizzle": minor
"@neon/realtime-kysely": minor
---

Add typed native subset callbacks and parent sources to server query handles.
Drizzle callbacks receive a prebound select builder and exposed parent fields;
Kysely callbacks use native typed column references. Each callback gets a fresh
builder over the reserved parent relation without a database connection.

Custom adapters can optionally supply native subset contexts; existing
preparation-only adapters remain supported. The official adapters now require
the core minor release containing the subset context types.
