---
"@neon/tools": patch
---

`database.inspect` `vacuum-stats` applies the Postgres 18 `autovacuum_vacuum_max_threshold` cap, so `expect_autovacuum` no longer reads `no` on Postgres 18 and 19 for large tables that autovacuum is about to process. `database.inspect` `subscriptions` adds a `kind` field (`table` or `sequence`), because Postgres 19 subscriptions also sync sequences. For a sequence, `lsn` is the publisher sequence's page LSN, not replication progress. On Postgres 14 through 17, `vacuum-stats` output is unchanged and `subscriptions` only gains the `kind` field.
