---
"neon": patch
---

`neon dev` now stops its local Functions and frees their ports when you close the terminal, and when you press Ctrl+C or send `SIGTERM` while a Function is still starting.
