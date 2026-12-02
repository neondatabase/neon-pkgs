---
"neon": patch
---

`neon link` and `neon init` now explain a `--project-id` the CLI cannot see by naming the credential in use (a profile's sign-in, a profile's API key, `NEON_API_KEY`, or `--api-key`) and the command that switches to one with access, instead of only suggesting the ID is wrong. SSO authorization errors on link's project and organization checks now reach the CLI's SSO recovery.
