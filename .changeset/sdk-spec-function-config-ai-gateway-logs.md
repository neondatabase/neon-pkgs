---
"@neon/sdk": minor
---

Refresh the vendored Neon OpenAPI spec. `functions.deploy` accepts `config`, a JSON-encoded map of config variables whose values the API returns, and `environment` now patches only write-only secret variables. `NeonFunctionDeployment` adds `secrets` (secret names) and `config` (config names and values). `ProjectBranchLogSource` adds `ai_gateway`, which answers `404` `telemetry_not_enabled` while the project's AI Gateway logs are not enabled.
