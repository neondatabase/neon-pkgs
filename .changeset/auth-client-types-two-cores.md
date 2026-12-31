---
"@neon/auth": patch
---

`createAuthClient` keeps the types of its plugin methods, such as `authClient.emailOtp`, in apps where the package manager installs `@better-auth/core` twice, as pnpm does.
