---
"neon": patch
---

`neon verify` fails when the migrations folder has a migration that the branch never applied and that is older than the last applied one, such as after merging two Git branches that both changed the schema. Drizzle skips it, and `neon verify` said "No pending migrations.". It now names the migration and says how to apply it.
