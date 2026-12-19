---
"@neon/config": major
"@neon/config-runtime": major
"@neon/env": major
---

**Breaking:** `envFiles` in `neon.ts` moved to `env.files`. The new `env` block also takes `pg: true`, which makes `neon env pull` write the libpq variables Neon Functions injects (`PGHOST`, `PGHOST_UNPOOLED`, `PGUSER`, `PGDATABASE`, `PGPASSWORD`).

```ts
// before
envFiles: ["apps/web/.env.local"],
// after
env: { files: ["apps/web/.env.local"], pg: true },
```

A `neon.ts` that still has `envFiles` fails to load and names `env.files`. Upgrade `@neon/config` and the `neon` CLI together: an older CLI fails on the `env` key.
