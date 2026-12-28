---
"@neon/ai-sdk-provider": minor
---

`neon()` suggests `claude-opus-5-6` and `claude-sonnet-5-6`, and no longer suggests the retired `gemini-3-6-flash`. `NeonKnownModelId` still includes `gemini-3-6-flash`, so code that uses it as a key compiles.
