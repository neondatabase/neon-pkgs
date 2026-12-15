---
"neon": minor
---

`neon env pull`, `link`, `init`, `checkout` and `deploy` now report when they keep or retrieve an existing Object Storage key. Use `neon env pull --service object-storage --create-storage-key` to create a separate key and leave existing keys active.
