---
"neon": patch
---

When you are signed out, `neon init -y --project-name <name> --region-id <region>` now also suggests `neon claim create` with that name and region. `neon link --project-name <name> --region-id <region>` run from a shell with no terminal suggests the same, instead of a bare `neon claim create` that created the project in the default region.
