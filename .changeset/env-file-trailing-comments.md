---
"neon": patch
---

`neon deploy --env` and every other command that reads a dotenv file now drop a `#` comment that follows a value, as dotenv and `node --env-file` do: `KEY="value" # note` reads as `value` and `PORT=587 # TLS` as `587`. A `#` after whitespace starts a comment even right after `=`, so `TITLE=Issue #5` now reads as `Issue` and `COLOR= #fff` as empty; quote the value to keep it (`TITLE="Issue #5"`). A `#` with no whitespace before it stays in an unquoted value, so `p#ss` still reads as `p#ss`.
