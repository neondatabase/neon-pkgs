---
"@neon/auth": patch
---

`createAuthClient` keeps the types of its plugin methods, such as `authClient.emailOtp`, when a package manager installs two copies of `@better-auth/core`, which a new app gets with pnpm.
