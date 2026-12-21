---
"@neon/config-runtime": patch
"neon": patch
---

Python function deploys now support up to 262,144 files, the same limit as Node.js. The CLI writes ZIP64 archives starting at 65,535 files instead of rejecting them, and preserves executable permissions.
