---
"@neon/tools": patch
---

The `projects.list` tool reads 100 projects per request when it is called without a `limit`, instead of the API's default of 10.
