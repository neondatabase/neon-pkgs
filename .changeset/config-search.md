---
"@neon/config": minor
"@neon/config-runtime": minor
"neon": minor
---

Add `search: true` to `neon.ts` to install Lakebase Search (the `lakebase_vector` and `lakebase_text` Postgres extensions) on the branch with `neon config apply`. `search: false` drops them with `--update-existing`; Postgres refuses the drop while an index depends on them. Requires Postgres 16 or later. `neon config add search` and `neon init --services search` write the key, and `neon config status` and `config init --from-branch` report it when both extensions are installed. `pullConfig` and `inspect` read it with `search: true`.
