---
"@neon/realtime": minor
---

Add server-side query handles that capture a parent definition, seal fresh
parent credentials, and seal concrete subset SELECTs against that exact parent.
Raw SQL and configured query adapters use the same parameter encoding as
existing query sealing.
