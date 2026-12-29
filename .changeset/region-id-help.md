---
"neon": patch
---

The help of `--region-id` in `neon projects create` and `neon vpc endpoint` links to the available regions instead of listing seven, one of which no longer accepts new projects. `neon link` offers only the regions in which your organization can create a project, and asks for the region ID when you use an organization API key, which can't list regions.
