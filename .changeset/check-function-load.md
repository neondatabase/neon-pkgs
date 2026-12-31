---
"@neon/config": minor
"@neon/config-runtime": minor
---

`apply` and `pushConfig` throw when a deployed Function can't load, with the reason, and add a warning when that can't be found out. The check is `checkFunctionLoad(invocationUrl)` in `@neon/config`, and `waitForFunctionLoad` in `@neon/config-runtime` also waits for Neon's own verdict. A `NeonApi` adapter of your own needs `checkBranchFunctionLoad` for it.
