---
"neon": patch
"@neon/config": patch
---

Wait for the `create_branch` operation to finish before returning a newly created branch in `neon checkout --create`, interactive `neon link` branch creation, and `@neon/config`'s `createBranch`. Previously, reading the new branch's Object Storage buckets immediately after creation could race with branch cloning and return an empty list, causing `neon checkout --create` to strip existing `AWS_*` variables from `.env.local`.
