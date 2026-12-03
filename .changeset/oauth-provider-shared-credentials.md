---
"@neon/tools": patch
"neon": patch
---

The `auth.oauthProviders.add` tool description and the `neon neon-auth oauth-provider` `--oauth-client-id` and `--oauth-client-secret` help say only Google can use Neon's shared OAuth app, and only for development; every other provider needs your own credentials. Before, they named only some providers as needing your own, though GitHub and Vercel do too. The `auth.oauthProviders.update` description says your own credentials replace Google's shared app.
