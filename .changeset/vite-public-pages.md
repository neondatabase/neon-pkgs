---
"@neon/vite": minor
---

`functionUrl("web")` returns the address of the pages, for a canonical link or a sitemap. In development, an app with TanStack Start renders in UTC, so a date without a `timeZone` fails before the deploy.
