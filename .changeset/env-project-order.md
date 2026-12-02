---
"@neon/env": minor
---

`neon-env run` and `neon-env export` now resolve the project like the `neon` CLI: `--project-id`, then `.neon`, then `NEON_PROJECT_ID`. When `.neon` and `NEON_PROJECT_ID` name different projects, `neon-env` uses `.neon` and prints which project it used and how to pick the other one. To keep using the variable's project, pass `--project-id "$NEON_PROJECT_ID"`.
