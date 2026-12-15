---
"@neon/config": minor
"neon": minor
---

`envFiles` in `neon.ts` lists the env files, relative to `neon.ts`, that `neon env pull` and the pull in `neon link`, `neon checkout`, and `neon deploy` write, as an array or as a function of the pulled branch such as `(branch) => branch.isProtected ? ["apps/web/.env.local"] : ["apps/web/.env.local", "packages/database/.env"]`. A file the list leaves out keeps what an earlier pull wrote, so avoid lists where a framework loads that file over a listed one.
