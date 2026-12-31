---
"@neon/auth": patch
---

`createAuthClient` and `createNeonAuth` keep the types of their plugin methods, such as `authClient.emailOtp`, when a package manager installs two copies of `@better-auth/core`, which a new app gets with pnpm.
