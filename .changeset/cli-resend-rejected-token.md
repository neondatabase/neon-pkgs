---
"neon": patch
---

A signed-in command whose request is answered 401 sends it once more after a second, because the Neon API can reject a valid token for a moment. Before, the CLI refreshed the login on the first 401. A 401 to an API key (`napi_…`) is still reported at once.
