---
"neon": minor
"@neon/sdk": major
"@neon/tools": major
"@neon/effect": minor
---

Add `step` to Loki range queries: `neon logs loki --step`, `loki.queryRange({ step })`, and the `logs.loki.queryRange` tool. `LokiQueryRangeResponse.data` is now a union of `streams` and `matrix` results; check `data.resultType` (`result.data.data.resultType` for tool results) before reading `stream` or `metric` labels.
