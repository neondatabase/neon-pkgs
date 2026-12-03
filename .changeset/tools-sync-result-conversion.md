---
"@neon/tools": patch
---

Tool results are converted to JSON-safe values without a Promise per value. A large result, such as `sql.run` with a high `max_rows`, converts in a fraction of the time and memory; results are unchanged.
