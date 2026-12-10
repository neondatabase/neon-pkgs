---
"@neon/sdk": patch
---

`retries` now applies to every page of a paginated method (`page()`, `all()`, `for await`) and to readiness polls (`waitForReadiness`, `operations.waitFor`, and the `realtime` mutations). These requests were sent once, so a single `423`, `429`, `503` or dropped GET connection failed the whole list or wait.
