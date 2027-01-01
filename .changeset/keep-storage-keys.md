---
"neon": patch
"@neon/env": patch
---

`neon env pull`, `link`, `init`, `checkout`, `deploy`, and `neon dev` keep the Object Storage and AI Gateway credentials in your env file while they work, reuse existing ones before they create one, and never revoke one. Without a `neon.ts`, a pull no longer overwrites an `AWS_PROFILE` setup or another provider's S3 settings.
