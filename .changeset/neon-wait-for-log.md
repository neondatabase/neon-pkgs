---
"neon": minor
---

Add `neon logs query --wait-for <text>` to poll for a new log message containing a case-sensitive literal substring. The command prints one matching record or exits nonzero at the deadline. Set `--timeout <seconds>` to override the 60-second default.
