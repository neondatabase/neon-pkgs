---
"@neon/sdk": patch
---

When Neon returns `423 Locked` without a usable `Retry-After`, the SDK waits 1–2 seconds before the first retry and 2–4 seconds before the second. This gives operations such as a compute restart time to finish before a branch reset retries.
