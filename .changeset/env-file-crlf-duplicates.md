---
"neon": patch
---

`neon env pull` now updates every assignment of a variable your `.env` file sets more than once, so the last one no longer keeps a stale value, and it leaves multi-line double-quoted values intact. `neon dev`, `neon env pull`, and `--env` read `.env` files with Windows (CRLF) line endings and multi-line double-quoted values, and decode `\n` and `\r` inside double quotes as dotenv does. Pulled values with line breaks are written as `\n` escapes that read back unchanged.
