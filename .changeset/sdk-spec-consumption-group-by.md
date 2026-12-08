---
"@neon/sdk": minor
---

Refresh the vendored Neon OpenAPI spec. `getConsumptionHistoryPerProjectV2` and `getConsumptionHistoryPerBranchV2`, and the `neon.consumption.perProjectV2` and `perBranchV2` methods, accept `group_by: "model"` (type `ConsumptionHistoryGroupBy`, exported from `@neon/sdk/raw`), which returns each AI Gateway metric once per model. `ConsumptionMetricValue` adds the optional `model` field that carries the model id.
