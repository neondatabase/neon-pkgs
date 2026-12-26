---
"@neon/config": minor
"neon": minor
---

`preview.realtime.allowedOrigins` in `neon.ts` can be a function of the branch that returns the list, such as `(branch) => branch.isDefault ? ["https://app.example.com"] : ["*"]`. With a function, `neon checkout` gives a new branch its own list instead of its parent's.
