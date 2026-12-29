---
"neon": patch
---

`neon checkout <name> --create` now works before the variables of your Functions are set. It creates the branch with the settings and services of `neon.ts`, leaves the Functions out, and names the variables to set for `neon deploy`. With `--env`, or when some of the variables are set, a missing one is still an error. Lifecycle hooks no longer get skipped when a Function reads an unset `process.env` variable.
