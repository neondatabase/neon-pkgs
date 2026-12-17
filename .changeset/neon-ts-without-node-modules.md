---
"@neon/config": minor
"neon": minor
---

Load a `neon.ts` in a repository without `node_modules`. When the config's directory can't resolve an installed `@neon/config`, the `import { defineConfig } from "@neon/config/v1"` at its top (and an import of `@neon/config` itself) now gets the copy that loads the file, which is the one bundled with the CLI. Before, the load failed with "Cannot find module '@neon/config/v1'", so every repository needed `npm install @neon/config` even when it held no JavaScript, such as one with only Python functions. A project that has `@neon/config` installed keeps using its own copy, exactly as before. A `neon.js` or `neon.mjs` without an installed copy is now loaded through jiti too, because Node's own `import()` can't substitute a module.
