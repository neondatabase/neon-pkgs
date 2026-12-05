---
"@neon/sdk": patch
"@neon/effect": patch
"@neon/tools": patch
"neon": patch
---

When a mutation's wait for its operations times out, the error now names the project, branch, and compute, lists the operations still running, and says to wait for them to finish and check the current state before retrying.
