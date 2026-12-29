---
"@neon/vite": patch
---

The Function `web` answers a page of the app, such as `/projects/1`, to clients that accept anything, such as curl and link previews, and `vite` answers 404 where the deployed app does: for a missing file, and for a route that ends like one, such as `/users/ana.smith`.
