---
"neon": patch
"@neon/config": patch
---

When `neon.ts` turns on Realtime in a project whose region doesn't have it, the error names the region and says to create a project in one that has it, instead of asking you to check the project and the API key. The CLI also lists the regions with Realtime.
