---
"neon": patch
---

`neon env pull` now updates every assignment of a variable your `.env` file sets more than once, so the last one no longer keeps a stale value, and it leaves multi-line quoted values intact. `neon dev`, `neon env pull`, and `--env` read `.env` files the way dotenv does: Windows (CRLF) line endings, multi-line values in double, single, or backtick quotes, and `\n` and `\r` escapes inside double quotes. Pulled values with line breaks are written as `\n` escapes that read back unchanged.
