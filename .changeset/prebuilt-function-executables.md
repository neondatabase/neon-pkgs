---
"@neon/config-runtime": patch
"neon": patch
---

`neon functions deploy --no-bundle` and `neon deploy` with `bundler: "none"` now preserve executable files in prebuilt Node.js functions. Mark a bundled tool executable before deploying it. The ZIP stores executable files as `0755` and other files as `0644`, without special permission bits. Redeploy the code to update an existing function.

In `@neon/config-runtime`, the file map from `bundleAsIs` records each file's mode, and `zipFunctionBundle` and `buildFunctionBundle` write it. Bytes you replace or copy in that map ship without an executable bit, as an inline bundler's files always have.
