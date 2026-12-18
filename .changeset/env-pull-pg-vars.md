---
"neon": major
---

**Breaking:** `neon env pull` reads its target files from `env.files` in `neon.ts` (previously `envFiles`), matching `@neon/config` 2. `env pull --pg`, or `env: { pg: true }` in `neon.ts`, also writes `PGHOST` (pooled), `PGHOST_UNPOOLED`, `PGUSER`, `PGDATABASE`, and `PGPASSWORD`, the same values Neon Functions injects. `--no-pg` overrides `neon.ts`, and `--env PGHOST` pulls one of them. A pull never removes existing `PG*` lines.
