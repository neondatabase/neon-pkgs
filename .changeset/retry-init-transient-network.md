---
"neon": patch
---

Retry installing `@neon/config` and `@neon/env` once in `neon init` and `neon config init` when the package manager fails with a transient network error (`ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, or `ERR_SOCKET_TIMEOUT`).
