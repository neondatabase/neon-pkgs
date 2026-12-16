---
"neon": minor
"@neon/sdk": major
"@neon/tools": major
---

Add `neon logs loki --step` and the SDK and agent-tool `step` input for Loki range queries. Accept seconds or Prometheus duration syntax, and reject the CLI flag on label endpoints. Preserve the full histogram matrix response, including numeric Unix-second timestamps and count strings; SDK and tools callers must check `data.resultType` (`"streams"` or `"matrix"`) before accessing `stream` or `metric` labels. The tools `execute()` result wraps the native Loki response in `data`, so tools callers narrow `result.data.data.resultType`.

Correct the relevant help and API documentation to describe the supported `sum by (...) (count_over_time(...))` histogram form. Raw log line limits do not control histogram precision.
