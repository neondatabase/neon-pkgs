---
"neon": minor
"@neon/sdk": major
"@neon/tools": major
"@neon/effect": minor
---

Add `neon logs loki --step` and the SDK and agent-tool `step` input for Loki range queries. Accept seconds or Prometheus duration syntax, and reject the CLI flag on label endpoints. Preserve the full histogram matrix response, including numeric Unix-second timestamps and count strings. This is a breaking TypeScript return-type change for SDK, tools, and Effect callers: check `data.resultType` (`"streams"` or `"matrix"`) before accessing `stream` or `metric` labels. The tools `execute()` result wraps the native Loki response in `data`, so tools callers narrow `result.data.data.resultType`. Effect callers receive the native response directly after yielding the Effect and narrow `response.data.resultType`. The Effect minor release moves from `0.5.x` to `0.6.0` to keep the breaking change outside the `^0.5` compatibility range.

Clarify that raw stream queries accept line or string-metadata filters, while parsers and aggregations are unsupported on the normalized logs endpoint. Preserve tuple element types through JSON-safe agent-tool results. Correct the relevant help and API documentation to describe the supported `sum by (...) (count_over_time(...))` histogram form. Raw log line limits do not control histogram precision.
