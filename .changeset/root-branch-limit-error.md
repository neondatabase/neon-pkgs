---
"@neon/sdk": patch
"@neon/tools": patch
"neon": patch
---

When a project has no room for another root branch, creating a schema-only branch or restoring a snapshot now fails with a message that says which branches count toward the limit and how to make room. Before, it said only `root branches limit exceeded`. The `branches.delete` tool no longer says that root branches can't be deleted.
