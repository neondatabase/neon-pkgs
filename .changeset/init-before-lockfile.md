---
"neon": patch
---

Without a lockfile, `neon init` now follows the project's `packageManager` pin or pnpm workspace and install layout. This fixes `EUNSUPPORTEDPROTOCOL` when `npx neon init` tried to install `@neon/config` and `@neon/env` with npm in a pnpm workspace using `workspace:*`.
