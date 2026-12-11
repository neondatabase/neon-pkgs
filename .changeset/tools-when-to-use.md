---
"@neon/tools": patch
---

Say when to use five entry-point tools in their descriptions, so agents pick them for requests that don't name Neon: `projects.create` (a new Postgres database), `branches.create` (an isolated copy to develop or test on), `auth.create` (app sign-up and login), `storage.buckets.create` (storing app files), and `functions.deploy` (hosting an API, webhook, or agent).
