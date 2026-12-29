---
"@neon/vite": minor
---

Support TanStack Start apps. The Function `web` serves the files of the build and renders the pages, and `call` works in a loader on the server. Pages render without the session of the visitor, and server functions and server routes of Start are refused. Use an endpoint of `api` instead. On another host, `neon({ anonymousPages: true })` does the same.
