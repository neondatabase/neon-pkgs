---
"@neon/config-runtime": patch
"neon": patch
---

A prebuilt function (`--no-bundle`, or `bundler: "none"`) whose source has a file over 2 GiB fails with an error that names the file. Before, it failed with `File size (...) is greater than 2 GiB`.
