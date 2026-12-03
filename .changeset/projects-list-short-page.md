---
"@neon/sdk": patch
"@neon/tools": patch
---

`projects.list({ limit })` returns no `cursor` on a page shorter than `limit`, so `.all()` and `for await` stop there instead of requesting an empty page. The `projects.list` tool reads 100 projects per request when it is called without a `limit`.
