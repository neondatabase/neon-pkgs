---
"@neon/config": patch
"@neon/config-runtime": patch
"neon": patch
---

`neon deploy`, `neon config apply`, and `pushConfig` no longer fail intermittently with `Neon Auth already exists for this branch` when `neon.ts` enables both `auth` and `dataApi`.
