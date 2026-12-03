---
"@neon/tools": patch
---

`sql.run` and `sql.runTransaction` parse only the rows they return. A query that returns more rows than `max_rows` uses less memory and CPU; results are unchanged.
