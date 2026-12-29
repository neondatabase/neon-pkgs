---
"@neon/vite": minor
---

`NEON_ENV_SOURCE=process` makes the plugin use only the environment and ignore `.env`, `.env.local` and `.neon`, for example to run an app in a container with the variables of another branch. When the dev server or the build needs a variable that the environment lacks, it stops instead of using a file.
