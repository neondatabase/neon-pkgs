---
"@neon/realtime": patch
---

Use native PostgreSQL UUID comparisons for declarative pagination instead of
casting UUID columns to text. Canonical lowercase UUID strings preserve the same
ordering on the client, while native comparisons allow leakproof continuation
predicates to pass through PostgreSQL's security barrier. Existing pagination
APIs, demand format and row decoding are unchanged.
