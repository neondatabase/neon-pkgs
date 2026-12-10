---
"neon": patch
---

`neon skills`, `neon skills update`, and the skills step of `neon init` and `neon bootstrap` now work in shells that set `core.fsmonitor` through `GIT_CONFIG_*` environment variables, as GitHub Copilot CLI does, instead of failing because the skills CLI refused to clone.
