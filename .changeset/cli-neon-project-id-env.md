---
"neon": minor
---

Commands that take `--project-id` now read the `NEON_PROJECT_ID` environment variable when the flag is omitted. It ranks below `--project-id` and above the project in `.neon`, the same order `neon-env run` uses. When it names a different project than `.neon`, the command prints a warning naming both.
