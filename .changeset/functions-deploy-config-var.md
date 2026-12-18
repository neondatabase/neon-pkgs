---
"neon": minor
---

`neon functions deploy --config-var KEY=VALUE` sets a readable config variable, whose value the API returns and `neon functions get <slug> --list-env-variables` prints. It's repeatable, and `--config-var KEY=` deletes the variable. `--env` keeps setting write-only secrets, and one name can't go to both flags. A name that's already a secret is refused (HTTP 409 `secret_reclassified`): remove it with `--env NAME=` first, then set it with `--config-var` in a later deploy. The hidden `--config KEY=VALUE` flag that shipped in 9.18.0 is now `--config-var`, and `--config` fails with an error that says so.
