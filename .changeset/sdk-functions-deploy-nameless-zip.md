---
"@neon/sdk": patch
---

`neon.functions.deploy` now uploads a `zip` given as a `File` with an empty name. Before, the API ignored it, so a first deploy failed with "no code bundle" and a redeploy kept serving the previous code.
