---
"neon": patch
---

`neon skills`, `neon skills update`, `neon init`, and `neon bootstrap` run the skills CLI with releases at least 7 days old, its dependencies included, so the install works behind registries and proxies that refuse newer releases. npx gets `--min-release-age=7` on npm 11.10 or newer and `--before=<date>` on older npm. A stricter npm `before` or `min-release-age` setting still applies, on npm 11.10 through 11.14 any such setting applies as is, and npm's `offline` setting skips the flag.
