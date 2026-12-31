---
"neon": patch
---

`neon env pull` now marks values it just wrote with `* value newly written to this file` instead of `* new credential value`, which read as if a new credential had been created. Pulling a branch's existing or inherited credential creates nothing.
