---
"@neon/ai-sdk-provider": patch
---

`neon()` no longer suggests the retired `gpt-5`, `gpt-5-mini`, and `gpt-5-nano` IDs. `NeonKnownModelId` still includes them so existing migration tables compile.
