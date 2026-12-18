---
"neon": patch
---

`neon deploy --env`, `neon config apply --env`, `neon checkout --env`, `neon dev`, and `neon env pull` now drop a `#` comment that follows a value in a dotenv file, as dotenv and `node --env-file` do: `KEY="value" # note` reads as `value` and `PORT=587 # TLS` as `587`. A `#` with no whitespace before it stays in an unquoted value, so `p#ss` still reads as `p#ss`.
