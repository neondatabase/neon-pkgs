---
"@neon/auth": patch
"@neon/neon-js": patch
---

The Next.js examples in the bundled docs and the `createNeonAuth` JSDoc now pass `next build` in apps with `cacheComponents` enabled. Server Components read the session inside `<Suspense>` instead of exporting `dynamic = 'force-dynamic'`, and the auth and settings `[path]` pages declare `generateStaticParams`.
