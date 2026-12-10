---
"@neon/sdk": patch
"neon": patch
---

API calls now send the API key only in the `Authorization: Bearer` header. Before, each generated API operation also sent it in `zenith` and `keycloak_token` cookies, and an `apiKey` function ran three times per request instead of once.
