---
"neon": minor
"@neon/sdk": major
"@neon/tools": minor
---

Add `neon logs loki --step` and the SDK and agent-tool `step` input for Loki range queries. Accept seconds or Prometheus duration syntax, and reject the CLI flag on label endpoints. Preserve the full histogram matrix response, including numeric Unix-second timestamps and count strings; SDK callers must now check `data.resultType` (`"streams"` or `"matrix"`) before accessing `stream` or `metric` labels.

Correct the relevant help and API documentation to describe the supported `sum by (...) (count_over_time(...))` histogram form. Raw log line limits do not control histogram precision.
