---
"neon": patch
---

`neon skills`, `neon skills update`, `neon init`, and `neon bootstrap` run the skills CLI with `npx --before=<date>` set to 7 days ago, so npm installs a skills CLI release and dependencies at least 7 days old and the install works behind registries and proxies that refuse newer releases. A stricter npm `before` or `min-release-age` setting still applies, and npm's `offline` setting skips `--before`.
