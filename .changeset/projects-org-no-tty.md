---
"neon": patch
---

`neon projects list` and `neon projects create` no longer open the organization picker without a terminal. With one organization they use it; with several they fail with an error that lists the IDs to pass with `--org-id`.
