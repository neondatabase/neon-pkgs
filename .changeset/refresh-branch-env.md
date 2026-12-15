---
"neon": patch
"@neon/env": patch
---

`neon deploy` and `neon checkout` keep variables for enabled services already in your env file when `neon.ts` omits them. With `neon.ts`, `neon env pull` restores enabled branch services and includes the AI Gateway only when declared, explicitly selected or already in the file. Without a policy, a plain pull still includes the gateway.

Replacing a missing Object Storage secret keeps a shared credential active while AI Gateway still uses it.
