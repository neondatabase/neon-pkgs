---
"@neon/config": minor
"neon": minor
---

`envFiles` in `neon.ts` lists the env files to write, relative to `neon.ts`, so `neon env pull` and the pull in `neon link`, `neon checkout`, and `neon deploy` write the branch's variables into each listed file, such as one per app in a monorepo. It is a list, or a function of the pulled branch that returns one, such as `(branch) => branch.isProtected ? ["apps/web/.env.local"] : ["apps/web/.env.local", "packages/database/.env"]`. `--file` still writes one file, and the output lists each file written.
