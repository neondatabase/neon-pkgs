---
"@neon/config": patch
"@neon/config-runtime": patch
"neon": patch
---

`neon config plan` and `neon deploy` check every page of branch functions and skip unchanged bundles when the last local upload is still active. Both commands show a `neon functions delete` command for a function still on the branch after you remove it from `neon.ts`, and note that another app may own it. The next deploy uploads unchanged code again after the deployment cache is deleted.
