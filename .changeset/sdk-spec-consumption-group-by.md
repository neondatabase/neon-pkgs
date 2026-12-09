---
"@neon/sdk": minor
---

Refresh the vendored Neon OpenAPI spec. `neon.consumption.perProjectV2` and `perBranchV2` accept `group_by: "model"` (type `ConsumptionHistoryGroupBy`), which returns each `ai_gateway_*` metric once per model with the model name in each value's new `model` field. Project settings add `postgres_telemetry_enabled`, the raw `updateProject` response adds `failed_restart_endpoint_ids`, function deploys accept the `python314` runtime, and the logs query error `reason` adds `response_too_large`.
