---
"@neon/config": minor
"@neon/config-runtime": minor
"neon": minor
---

Add `search: true` to `neon.ts` to install Lakebase Search (the `lakebase_vector` and `lakebase_text` extensions, Postgres 16 or later) with `neon config apply`; `search: false` drops them with `--update-existing`. `neon config add search` and `neon init --services search` write the key, and `neon config status --search` and `config init --from-branch` read it from the branch.
