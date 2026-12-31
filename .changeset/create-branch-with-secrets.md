---
"neon": patch
---

`neon link --branch <name> --create` and `neon checkout <name> --create` work when your own secrets are set and a Function in `neon.ts` also requires a variable that only the new branch can provide, such as `NEON_REALTIME_URL`. The branch is created without the Functions, and a warning says how to deploy them. When `neon link --create` can't create the branch, `.neon` stays as it was instead of naming the default branch.
