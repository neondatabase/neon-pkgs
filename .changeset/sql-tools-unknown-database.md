---
"@neon/tools": patch
---

Without `role_name` or a pinned role, the SQL tools and `postgres.connectionString` now reject a `database_name` the Neon API does not list on the branch, such as Neon's reserved `postgres`, with a `NeonClientError` that names the branch's databases and how to retry, instead of a bare 404 `database not found`.
