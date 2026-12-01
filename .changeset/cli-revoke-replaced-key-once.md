---
"neon": patch
---

`neon profile create` and `neon profile remove` print one line about the API key they revoke. A key that was already revoked is reported as already invalid instead of "may still be live", and a failed revoke warns once, with the reason.
