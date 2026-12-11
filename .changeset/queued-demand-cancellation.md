---
"@neon/realtime-tanstack": patch
---

Settle a cancelled queued demand without waiting for an unrelated finite read, while preserving read order and completion after accepted writes become queryable.
