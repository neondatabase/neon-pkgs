---
"@neon/config-runtime": patch
"neon": patch
---

`neon functions deploy` and `neon deploy` name the file when a prebuilt function's source contains one larger than the 1 GiB archive limit. Before, a file over 2 GiB failed with `File size (...) is greater than 2 GiB`.
