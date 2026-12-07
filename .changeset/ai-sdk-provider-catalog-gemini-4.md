---
"@neon/ai-sdk-provider": major
---

Add `gemini-4-hydrogen` and `gemini-4-neon` to the known model ids, and drop the `temperature`, `topP`, `frequencyPenalty`, and `presencePenalty` call options both reject, each with a warning. Remove `deepseek-v4-1-flash`, which the gateway catalog no longer lists, from `NeonKnownModelId`; code that names it in a position typed as `NeonKnownModelId` no longer compiles, while `neon("deepseek-v4-1-flash")` still type-checks through the `string` fallback.
