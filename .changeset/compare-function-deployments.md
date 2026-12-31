---
"neon": patch
---

`neon config plan` and `neon deploy` show no change for a function whose code, runtime and variables match its last deployment from this machine, and `neon deploy` doesn't upload it again. Both warn about a function that is on the branch but missing from `neon.ts`.
