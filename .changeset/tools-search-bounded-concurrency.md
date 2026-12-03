---
"@neon/tools": patch
---

`resources.search` searches at most 20 projects at a time. It used to request every project of an organization at once, up to 1,200 open connections, which failed with `EMFILE` or `ECONNRESET` for accounts with many projects and broke other requests in the same process.
