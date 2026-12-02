---
"neon": patch
"@neon/sdk": patch
---

Describe the organization spending limit as a spending notification threshold. `neon orgs spending-limit` help, table output, and messages, and the SDK's `organizations.spendingLimit` docs now say it sets a threshold that emails organization admins at 80% and 100% and does not suspend computes. The command name, SDK methods, and the API's `spending_limit_cents` field are unchanged.
