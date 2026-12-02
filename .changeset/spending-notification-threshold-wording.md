---
"neon": patch
"@neon/sdk": patch
---

`neon orgs spending-limit` and the SDK's `organizations.spendingLimit` now describe the amount as a spending notification threshold: Neon emails organization admins at 80% and 100% and keeps computes running. Command, method, and field names are unchanged.
