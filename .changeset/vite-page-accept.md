---
"@neon/vite": patch
---

The Function `web` answers a page of the app, such as `/projects/1`, to clients that don't ask for `text/html`, such as curl and link previews, and `vite` answers 404 for a missing file as the deployed app does.
