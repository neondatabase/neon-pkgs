---
"@neon/tools": minor
---

`branches.create` accepts `schema_only: true`, which copies the parent's schema without its rows. It works with `parent_id`, `parent_lsn`, `parent_timestamp`, and `compute`, and rejects `no_compute`.
