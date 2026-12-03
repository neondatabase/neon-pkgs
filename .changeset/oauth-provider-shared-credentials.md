---
"@neon/tools": patch
"neon": patch
---

The `auth.oauthProviders.add` tool description and the `neon neon-auth oauth-provider` `--oauth-client-id` and `--oauth-client-secret` help say only Google can use Neon's shared OAuth credentials, and only for development and pre-production testing; every other provider, and Google in production, needs your own `client_id` and `client_secret`. Before, they named only some providers as needing your own, though GitHub and Vercel do too. The `auth.oauthProviders.update` description says Neon Auth starts with Google on the shared credentials and that sending your own credentials replaces them.
