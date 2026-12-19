---
"@neon/sdk": major
"@neon/tools": major
"@neon/effect": minor
---

Add `step` to Loki range queries in `neon.logs.loki.queryRange({ step })` and the `logs.loki.queryRange` tool. `LokiQueryRangeResponse.data` is now a union of `streams` and `matrix` results, with histogram series typed as `LokiMetricSeries`; check `data.resultType` (`result.data.data.resultType` for tool results) before reading `stream` or `metric` labels.
