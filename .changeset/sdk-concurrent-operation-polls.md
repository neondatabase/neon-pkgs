---
"@neon/sdk": patch
---

Readiness waits poll every pending operation at once instead of one after another, so a create that starts several operations (a branch with its compute, a project) returns sooner.
