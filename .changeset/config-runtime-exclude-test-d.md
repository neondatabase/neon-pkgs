---
"@neon/config-runtime": patch
---

Exclude `*.test-d.*` type-test files from the published build so the package tarball no longer ships `run-hook.test-d` or bundled Vitest dependencies (`vitest`, `@vitest/*`, `chai`, `expect-type`, `loupe`, `tinyrainbow`).
