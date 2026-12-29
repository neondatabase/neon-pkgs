---
"@neon/sdk": patch
---

`createNeonClient` with an OAuth access token sends a request answered 401 once more after a second, because the Neon API can reject a valid token for a moment. API keys (`napi_…`) and `retries: 0` still get the 401 at once.
