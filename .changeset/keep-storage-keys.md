---
"neon": patch
"@neon/env": patch
---

`neon env pull`, `link`, `init`, `checkout`, `deploy`, and `neon dev` keep the Object Storage key in your env file while it works, reuse an existing key before they create one, and never revoke one. Without a `neon.ts`, a pull no longer overwrites an `AWS_PROFILE` setup or another provider's S3 settings.
