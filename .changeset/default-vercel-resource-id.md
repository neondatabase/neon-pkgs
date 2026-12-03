---
"@neon/vercel-oidc": minor
---

Make resourceId optional in createVercelResourceTokenProvider, defaulting to NEON_VERCEL_RESOURCE_ID. Explicit resource IDs take precedence, and missing or blank IDs fail at provider creation with a configuration error.
