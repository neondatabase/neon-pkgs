---
"@neon/sdk": minor
---

Refresh the vendored Neon OpenAPI spec. The raw `getConsumptionHistoryPerProjectV2` and `getConsumptionHistoryPerBranchV2` responses add the optional `degraded_sources` (type `ConsumptionHistoryDegradedSources`, values `ai_gateway`), which lists sources whose metrics are missing because their read failed; the `neon.consumption` v2 methods still return items only. The logs `query`, `fields`, and `fieldValues` operations type a `429` returned with `Retry-After` when log read capacity is exhausted. `@neon/sdk/raw` also exports the new `VercelResourceTokenIdentity` type.
