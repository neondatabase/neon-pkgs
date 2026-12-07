---
"neon": patch
---

`neon login` no longer crashes with `spawn xdg-open ENOENT` (or `spawn open ENOENT`) when no browser launcher is on PATH, such as the standalone binary on a headless Linux host. It prints a warning with the sign-in URL and keeps waiting; the URL finishes sign-in from a browser on that machine or through a port forwarded to it.
