---
"neon": patch
---

When a project has no room for another root branch, `neon branches create --schema-only` and `neon snapshots restore` say which branches count toward the limit and print the commands that make room. Before, they said only `root branches limit exceeded`.
