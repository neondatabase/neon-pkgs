---
"@neon/vite": minor
---

`neon({ setup: "npm run setup" })` names the command that prepares a branch, and the errors about missing variables say to run it instead of `neon env pull`. `resolveAppOrigin` says where to set `APP_ORIGIN` when it is missing.
