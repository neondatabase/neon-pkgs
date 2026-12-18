---
"neon": patch
---

`neon dev` now removes inherited variables such as `constructor` and `toString` when their optional `neon.ts` declarations resolve to an empty or undefined value. `onUndefined: "skip"` keeps the inherited value.
