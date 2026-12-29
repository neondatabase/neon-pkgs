---
"@neon/vite": minor
---

`NEON_ENV_SOURCE=process` makes the plugin take every variable from the environment and ignore `.env`, `.env.local` and `.neon`, for example to run an app in a container with the variables of another branch. A variable that is missing in the environment stops Vite and is never taken from a file.
