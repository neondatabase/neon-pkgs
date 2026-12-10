---
"neon": patch
---

`neon deploy --env`, `neon config apply --env`, `neon checkout --env`, `neon dev`, and `neon env pull` no longer read a `#` comment that follows a value as part of the value. `KEY="value" # comment` reads as `value` and `PORT=587 # TLS` as `587`; before, `neon deploy --env` uploaded the quotes and the comment as the Function's variable. In an unquoted value a `#` starts a comment only after whitespace, so `p#ss` and `#fff` read as before.
