---
"@neon/vite": patch
---

Build a Function again as soon as Vite's watcher reports an edit to one of its files, instead of waiting for esbuild's watch mode to notice it, which took 1.3 seconds in the middle and up to 2.8 seconds. A request sent right after the edit waits for the new build.
