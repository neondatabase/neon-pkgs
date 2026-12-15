---
"neon": patch
"@neon/env": patch
---

`neon deploy` keeps variables for enabled services already in your env file when `neon.ts` omits them. `neon env pull` restores all enabled branch services by default, even with a partial `neon.ts`.

Replacing a missing Object Storage secret keeps a shared credential active while AI Gateway still uses it.
