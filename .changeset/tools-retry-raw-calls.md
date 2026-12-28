---
"@neon/tools": patch
---

`resources.search`, `migrations.prepare` and `queryTuning.prepare` now retry their shared-projects and branch-creation requests like every other tool request: on `423`, `429` and `503`, and once when an OAuth token is rejected.
