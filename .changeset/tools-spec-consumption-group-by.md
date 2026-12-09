---
"@neon/tools": minor
---

The `consumption.perProjectV2` and `consumption.perBranchV2` tools take a `group_by` input (`model`) that splits AI Gateway metrics per model, and their results carry each value's `model`. `functions.deploy` accepts the `python314` runtime, and project settings add `postgres_telemetry_enabled`. `registerNeonTools` from `@neon/tools/mcp` no longer publishes the ±`Number.MAX_SAFE_INTEGER` bounds Zod adds to integer inputs; the tools still validate them.
