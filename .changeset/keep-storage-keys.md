---
"neon": minor
"@neon/env": patch
---

On branches with buckets, `neon env pull`, `neon env pull -s object-storage`, `link`, `init`, `checkout` (new or existing branch) and `deploy` reuse a storage key, refresh rotated secrets and create a key when none is reusable. Use `neon env pull -s object-storage --create-storage-key` for a separate key.

After hooks resolve storage in memory with `--no-env-pull`. `neon dev` and `neon-env` leave shared storage keys active when switching to a branch default.
