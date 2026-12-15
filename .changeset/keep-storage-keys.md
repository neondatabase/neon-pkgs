---
"neon": minor
"@neon/env": patch
---

On a branch with a bucket, `neon env pull -s object-storage` writes the storage variables and `neon env pull` includes them alongside the other selected services. Both reuse an existing key or create one if none is available. Use `neon env pull -s object-storage --create-storage-key` for a separate key.

Checkout and deploy hooks retrieve the current secret after rotation. `neon dev` and `neon-env` leave shared storage keys active when switching to a branch default.
