---
"neon": minor
---

Commands that take `--project-id` now read the `NEON_PROJECT_ID` environment variable when neither the flag nor the closest `.neon` names a project. A linked directory keeps its project; pass `--project-id` to target another one.
