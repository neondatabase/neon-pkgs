---
"neon": major
---

**Breaking:** `neon env pull` reads its target files from `env.files` in `neon.ts` (previously `envFiles`), matching `@neon/config` 2. `env pull --pg`, or `env: { pg: true }` in `neon.ts`, also writes `PGHOST` (pooled), `PGHOST_UNPOOLED`, `PGUSER`, `PGDATABASE`, and `PGPASSWORD`, the same values Neon Functions injects, and later pulls into that file, including the one in `checkout`, keep them on the current branch. That refresh covers any file with a Neon `PGHOST` / `PGHOST_UNPOOLED` pair, including one written by another tool such as `vercel env pull`; pass `--no-pg` or set `env: { pg: false }` to keep those values. `--no-pg` overrides `neon.ts`, and `--env PGHOST` pulls one of them. A pull never removes `PG*` lines.
