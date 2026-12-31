---
"neon": patch
---

`neon dev` now stops its local Functions and frees their ports when you press Ctrl+C, close the terminal or send it `SIGTERM`, also while a Function is still starting.
