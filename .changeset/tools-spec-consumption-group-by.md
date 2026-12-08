---
"@neon/tools": minor
---

`consumption.perProjectV2` and `consumption.perBranchV2` (`get_project_consumption` and `get_branch_consumption` on the Neon MCP server) take an optional `group_by: "model"` input that returns each AI Gateway metric once per model, and their output metric values add the optional `model` field. The matching `@neon/tools/schemas` query schemas accept `group_by`.
