---
"neon": patch
---

Errors sent with telemetry now replace profile names, the ones you pass with `--profile`, `NEON_PROFILE`, or `neon profile create|rotate-key|remove` and the ones listed in `profiles.json`, with `<redacted profile>`. The terminal still prints them.
