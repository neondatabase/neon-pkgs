---
"@neon/tools": patch
"neon": patch
---

The `logs.loki.queryRange` tool description and `neon logs loki --help` now document `sum by (...) (count_over_time(...))` count queries and string metadata filters such as `| log_source="postgres"`. The tool's output schema types the `matrix` that count queries return.
