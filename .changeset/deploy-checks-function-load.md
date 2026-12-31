---
"neon": patch
---

`neon deploy`, `neon config apply`, `neon checkout` and `neon functions deploy` exit with 1 when a Function was built but can't load, for example because it throws when a variable is missing, and name the Function and the reason. Before, they reported success. `--no-wait` skips the check.
