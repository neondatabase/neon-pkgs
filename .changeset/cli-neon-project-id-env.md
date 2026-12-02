---
"neon": minor
---

Commands that take `--project-id` now read the `NEON_PROJECT_ID` environment variable when neither the flag nor the closest `.neon` names a project and `--org-id` is not passed. A linked directory keeps its project; pass `--project-id` to target another one.
