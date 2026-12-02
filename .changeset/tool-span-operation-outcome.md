---
"@neon/tools": patch
---

Effect tools keep their `NeonTools.<id>` span ok when an operation Neon accepted fails, is cancelled, or outlasts the wait (`NeonOperationError`, `NeonWaitTimeoutError`). The span still records `error.type`.
