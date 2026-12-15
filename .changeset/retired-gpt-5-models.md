---
"@neon/ai-sdk-provider": patch
---

Remove the retired `gpt-5`, `gpt-5-mini`, and `gpt-5-nano` IDs from autocomplete and `NeonKnownModelId`. Assigning these IDs to `NeonKnownModelId` no longer compiles, while `neon()` still accepts any string.
