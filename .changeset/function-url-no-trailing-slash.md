---
"neon": patch
"@neon/sdk": patch
"@neon/config": patch
---

Function URLs no longer end in `/`, so `<url>/webhook` reaches your function as `/webhook` instead of `//webhook`.
