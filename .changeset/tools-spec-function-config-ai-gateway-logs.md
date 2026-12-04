---
"@neon/tools": minor
---

`functions.deploy` takes a `config` input for config variables whose values the API returns, and `environment` now sets only write-only secret variables. Its output adds `secrets` and `config`. The `source` input of `logs.query` and `logs.fieldValues` accepts `ai_gateway`.
