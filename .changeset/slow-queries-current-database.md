---
"@neon/tools": patch
---

`queries.listSlow` (`list_slow_queries`) returns only statements that ran in the selected database. Before, it ranked statements from every database on the compute, so another database's queries could fill the result.
