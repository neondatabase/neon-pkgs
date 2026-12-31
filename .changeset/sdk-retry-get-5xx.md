---
"@neon/sdk": patch
---

The SDK now retries a `GET` that answers `500` or `502`, so one failed readiness poll no longer reports a branch or project that Neon already created as failed. Mutations are still never resent after a `500` or `502`.
