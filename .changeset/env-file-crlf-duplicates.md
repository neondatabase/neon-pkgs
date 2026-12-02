---
"neon": patch
---

`neon env pull` now updates every line of a variable that your `.env` file assigns more than once, so the last line no longer keeps a stale value. `neon dev`, `neon env pull`, and `--env` read `.env` files with Windows (CRLF) line endings, and values with line breaks are written as `\n` escapes that read back unchanged.
