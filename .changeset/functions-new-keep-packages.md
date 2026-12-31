---
"neon": patch
---

`neon functions add --template` and `neon functions new --template` keep the version of every package that your `package.json` already has. They used to replace it with the version of the template, even when yours was newer. The output names the packages it kept, and prints the command to upgrade the ones that are older than the template's.
