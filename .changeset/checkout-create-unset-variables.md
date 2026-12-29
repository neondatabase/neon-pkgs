---
"neon": patch
---

`neon checkout <name> --create` now creates the branch when none of the variables that your Functions require is set. It applies the rest of `neon.ts`, leaves out the Functions and their triggers, and names the variables in a warning. With `--env`, or with some of the variables set, a missing one is still an error.
