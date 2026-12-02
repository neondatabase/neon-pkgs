---
"neon": minor
---

Commands that take `--project-id` now read the `NEON_PROJECT_ID` environment variable when the flag is omitted. It ranks below `--project-id` and above the project in `.neon`, the same order `neon-env run` uses. When it names a different project than `.neon`, commands print a warning naming both, and `neon checkout` refuses to relink `.neon` unless you pass `--project-id`.
