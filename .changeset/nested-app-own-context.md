---
"neon": patch
---

`neon link` run inside an app that has its own `package.json` and `neon.ts`, under an already-linked folder, now links the app in its own `.neon` and pulls env vars into it instead of relinking the folder. Other commands run there keep using the folder's `.neon` and print a warning until the app is linked.
