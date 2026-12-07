---
"neon": patch
---

When `neon init`, `neon config init`, `neon config add`, or `neon functions new` cannot install `@neon/config` and `@neon/env` because the project's package manager (such as pnpm or bun) is not on PATH, the output now says so, and says to add it to PATH or install it, for example with `npm install -g pnpm`.
