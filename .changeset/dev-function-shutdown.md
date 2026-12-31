---
"neon": patch
---

`neon dev` now stops its local Functions and frees their ports when it gets `SIGINT`, `SIGTERM` or `SIGHUP`, also while a Function is still starting.
