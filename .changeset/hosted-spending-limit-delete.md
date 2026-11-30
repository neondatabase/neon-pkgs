---
"@neon/tools": patch
---

Publish `delete_organization_spending_limit` using the existing admin-only spending-limit delete tool. Delete removes the threshold, suspension, and notification emails; use `disable_organization_spending_limit` to retain the threshold and emails. Delete requires approval and is unavailable in read-only mode.
