---
"neon": patch
---

`neon config plan` and `neon deploy` show no change for a function whose code, runtime and variables match its last deployment from this machine, and `neon deploy` doesn't upload it again. When `neon.ts` declares other functions, or this machine deployed to the branch before, both warn about a function on the branch that is missing from `neon.ts`.
