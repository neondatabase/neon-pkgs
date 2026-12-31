---
"neon": patch
---

`neon deploy`, `neon checkout`, `neon link`, and `neon env pull` keep the Auth, Data API, Realtime, and AI Gateway variables in your env file when `neon.ts` leaves out a service that the branch still has. Without a `neon.ts`, they no longer overwrite an `AWS_PROFILE` setup or another provider's S3 settings.
