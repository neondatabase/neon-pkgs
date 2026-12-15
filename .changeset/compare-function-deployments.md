---
"@neon/config": patch
"@neon/config-runtime": patch
"neon": patch
---

`neon config plan` and `neon deploy` check every page of branch functions and skip unchanged bundles when the last local upload is still active. Both commands show how to delete functions that are still on the branch after you remove them from `neon.ts`.
