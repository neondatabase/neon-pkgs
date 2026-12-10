---
"neon": patch
---

Fix the standalone `neon` binaries failing to evaluate `neon.ts` or `neon.mjs`, so `neon env pull`, `neon config plan`, and the other commands that read the project config work in them.
