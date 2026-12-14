---
"@neon/realtime": patch
---

Remove the optional `dangerously_bypass_rls` claim from the published capability v3 schema (`@neon/realtime/schema/realtime-query-capability-v3.schema.json`). No SDK API set it and the Realtime server never read it, so nothing changes at runtime.
