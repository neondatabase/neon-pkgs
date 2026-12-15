---
"@neon/config": patch
"@neon/config-runtime": patch
"neon": patch
---

`neon deploy`, `neon config apply`, and `pushConfig` no longer fail intermittently with `Neon Auth already exists for this branch` when one push enables both `auth` and a Neon Auth Data API. The push now creates the Data API first, which sets up Neon Auth, and then enables Neon Auth on the branch. If that Neon Auth uses a provider other than `better_auth`, the push fails and names the provider.
