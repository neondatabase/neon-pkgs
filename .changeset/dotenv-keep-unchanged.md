---
"neon": patch
---

`neon env pull`, `deploy`, `link`, `checkout` and the other commands that pull variables no longer write a `.env` file whose content stays the same. A dev server that watches the file, such as Vite, keeps running, and open pages keep their state.
