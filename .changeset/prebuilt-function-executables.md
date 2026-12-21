---
"@neon/config-runtime": patch
"neon": patch
---

`neon functions deploy --no-bundle` and `neon deploy` with `bundler: "none"` now preserve executable files in prebuilt Node.js functions. Mark a bundled tool executable before deploying it. The ZIP stores executable files as `0755` and other files as `0644`, without special permission bits. Redeploy the code to update an existing function.
