---
"neon": patch
---

`neon login` no longer crashes with `spawn xdg-open ENOENT` (or `spawn open ENOENT`) when no browser launcher is on PATH, such as the standalone binary on a headless Linux host. It prints a warning with the sign-in URL and keeps waiting, so you can still finish signing in by opening that URL.
