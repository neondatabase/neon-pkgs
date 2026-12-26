---
"neon": patch
---

`neon dev` answers a request with a backslash in its path with 400, instead of passing it to the Function with a slash. This updates `hono` and `@hono/node-server` to versions that fix published security advisories.
