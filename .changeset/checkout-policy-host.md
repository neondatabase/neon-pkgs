---
"@neon/config-runtime": patch
"neon": patch
---

`neon checkout --create` now uses the selected API host when creating a branch from `neon.ts`. `createBranch` accepts `apiHost` for the same purpose.
