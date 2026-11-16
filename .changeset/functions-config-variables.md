---
"neon": minor
---

`neon functions deploy` gains `--config KEY=VALUE` (repeatable) for readable config variables, next to `--env`, which keeps setting write-only secrets. A name given to both flags is rejected before any request is sent. `neon functions get --list-env-variables` now lists each variable with its class (`secret` or `config`) and, for config variables, its value.
