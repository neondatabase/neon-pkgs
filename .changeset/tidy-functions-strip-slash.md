---
"neon": patch
---

`neon functions get` and `neon functions list` no longer print a trailing slash on a function's invocation URL. Appending a route such as `/webhook` therefore produces `/webhook` instead of `//webhook`.
