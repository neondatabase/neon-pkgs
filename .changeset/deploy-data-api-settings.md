---
"neon": patch
"@neon/config-runtime": patch
---

`neon deploy`, `neon config apply` and `pushConfig` preserve existing Data API settings omitted from `neon.ts` when updating other settings. The CLI confirmation shows only declared settings.
