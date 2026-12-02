---
"@neon/realtime-tanstack": minor
---

Support `syncMode: "on-demand"` collections with application-owned `sealSubset`
transport. Load TanStack-planned subsets, complete loads after their collection
commits are queryable, and handle cancellation, reuse and reset recovery while
preserving the existing parent refresh callback and optimistic write handling.
