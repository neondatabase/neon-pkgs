---
"@neon/sdk": minor
"@neon/effect": minor
---

API errors now carry `cfRay`, the Cloudflare Ray ID from the response's `CF-Ray` header. It is the only id on an error Cloudflare returned itself, such as a 524 timeout; quote it, with `requestId` when present, in support requests. When the error body has no `request_id`, `requestId` now reads the `X-Neon-Ret-Request-Id` header the Neon API sends, then falls back to `X-Request-Id` as before.
