---
"neon": patch
---

The Neon Auth steps `neon deploy` prints for a Next.js app now say to read the session and query the database inside `<Suspense>`, and to run the app's production build: setup is done only when the build passes.
