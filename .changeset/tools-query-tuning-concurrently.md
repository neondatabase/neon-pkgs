---
"@neon/tools": patch
---

`queryTuning.complete` now applies `suggested_sql_statements` one at a time, in order, outside a transaction, so `CREATE INDEX CONCURRENTLY` works. When one of several statements fails, the rest are skipped and the error says how many were already applied.
