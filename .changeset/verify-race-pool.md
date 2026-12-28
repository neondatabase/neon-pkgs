---
"@neon/verify": patch
---

`race` says after half a second that the pool has too few connections, instead of waiting for `timeoutMs`. Before, Vitest could stop the test first and hide the reason.
