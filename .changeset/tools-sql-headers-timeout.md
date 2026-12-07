---
"@neon/tools": patch
---

A SQL statement still running when the SQL-over-HTTP request stops waiting for a response (300 seconds by default in Node) now throws `NeonClientError` saying Neon stopped it and to run longer statements over a direct Postgres connection, instead of a network error.
