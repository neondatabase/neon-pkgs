---
"neon": patch
---

`neon env pull` now rejects an empty `--file` argument instead of updating the default dotenv file. The summary keeps paths like `..env` and `..app/.env` relative to the working directory.
