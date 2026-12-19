---
"neon": patch
---

`neon checkout --project-id` now writes the target project's organization to `.neon` when switching projects and removes the previous organization for personal projects. If `.neon` already lists the wrong organization, run `neon link --project-id <id> --branch <branch> --no-env-pull` to repair it without updating local env files.
