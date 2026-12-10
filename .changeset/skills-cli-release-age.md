---
"neon": patch
---

`neon skills`, `neon skills update`, `neon init`, and `neon bootstrap` run the newest skills CLI release published at least 7 days ago (longer when npm's `min-release-age` or `before` is stricter), so they work behind registries and proxies that block new releases. They run `skills@latest` when no release qualifies or npm's `offline` setting is on, and a failed registry lookup now fails before the skills CLI runs.
