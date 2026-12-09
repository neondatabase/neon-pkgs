---
"@neon/sdk": minor
---

Refresh the vendored Neon OpenAPI spec. `neon.consumption.perProjectV2` and `perBranchV2` accept `group_by: "model"`, which returns each `ai_gateway_*` metric once per model with the model name in the new `ConsumptionMetricValue.model` field. `neon.functions.deploy` accepts `runtime: "python314"`, and the logs query error `reason` adds `response_too_large`.
