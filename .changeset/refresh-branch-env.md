---
"neon": patch
"@neon/env": patch
---

`neon deploy` keeps variables for enabled services already in your env file when `neon.ts` omits them. With a partial `neon.ts`, `neon env pull` now restores enabled branch services and requests the AI Gateway even on a fresh file. The gateway has no enabled flag, so this can reveal or mint a branch credential. Use `neon env pull --config ./neon.ts` to keep the previous policy-only behavior.

Replacing a missing Object Storage secret keeps a shared credential active while AI Gateway still uses it.
