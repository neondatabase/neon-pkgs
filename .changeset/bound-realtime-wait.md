---
"@neon/env": patch
"neon": patch
---

`fetchEnv` and `neon env pull` fail after a minute when a Realtime change on the branch doesn't finish, instead of waiting forever.
