---
"@neon/vite": patch
---

A running dev server of a TanStack Start app follows `neon checkout`. It stayed on the branch it was started with, because Start copies `.env.local` into the environment, where the copy counted as a variable of the shell. When the server can't start on the new branch, it now stops the Functions instead of answering from the old one. `NEON_ENV_SOURCE=process` and tests with Vitest no longer take values from a dotenv file for variables of the shell in such an app.
