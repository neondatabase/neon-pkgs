---
"@neon/config": minor
"@neon/config-runtime": minor
"neon": minor
---

A Function env declaration in `neon.ts` takes `type: "secret" | "config"`. `"secret"` stays the default. `neon deploy` and `neon config apply` deploy `type: "config"` variables as readable config variables, and `neon config plan` lists them on `config set` and `config unset` lines. `neon functions get --list-env-variables` names its column `Type`.
