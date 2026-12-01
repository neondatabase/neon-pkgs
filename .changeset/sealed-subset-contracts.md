---
"@neon/realtime": minor
---

Add the JSON-compatible `SealedSubset<Row>` type and publish the subset-grant schema under stable and versioned exports. Subset grants bind an exact parent and a separately parameterized complete subset query, and cannot authorize parent subscriptions or renewals. This establishes the contracts for the following query-driven sync APIs without changing existing subscriptions.
