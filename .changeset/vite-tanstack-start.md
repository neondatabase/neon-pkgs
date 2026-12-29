---
"@neon/vite": minor
---

Support TanStack Start apps. The Function `web` serves the files of the build and renders the pages, and `call` works in a loader on the server. Server functions and server routes of Start are refused, because they would be a second API without the session of `api`.
