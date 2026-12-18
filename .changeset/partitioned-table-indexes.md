---
"@neon/tools": patch
---

`schema.describeTable` (`describe_table_schema` over MCP) now lists the indexes of a partitioned table and of a materialized view. It returned an empty `indexes` list for both.
