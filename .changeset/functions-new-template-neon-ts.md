---
"neon": minor
---

`neon functions new` reads the `neon.ts` a template ships next to each function (`functions/<operation>.neon.ts`) and merges what the selected functions need into your `neon.ts`: services such as `aiGateway`, buckets, and Function Triggers bound to the scaffolded function. Services are only turned on, and a bucket or trigger your `neon.ts` already declares is kept.
