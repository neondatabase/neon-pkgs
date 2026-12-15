---
"neon": patch
---

`neon skills`, `neon skills update`, `neon init`, and `neon bootstrap` run the skills CLI and its dependencies from releases at least 7 days old, so installs succeed behind registries and proxies that enforce a release cooldown. Stricter npm `before` or `min-release-age` settings still apply, and npm's `offline` setting skips the flag.
