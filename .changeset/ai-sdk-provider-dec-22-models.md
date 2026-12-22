---
"@neon/ai-sdk-provider": minor
---

Add `gemini-nano-banana-3`, `gemini-helium`, `glm-5-4`, `kimi-k3-1-pro-fast`, `deepseek-v4-1-flash-1017`, `deepseek-v4-1-flash-1017-fast`, and `deepseek-v4-1-flash-1214-fast` to the known model ids. The provider drops the call options `gemini-nano-banana-3` and `gemini-helium` reject and reports each one in `result.warnings`: `temperature`, `topP`, `frequencyPenalty`, and `presencePenalty`, plus `seed` on `gemini-nano-banana-3`.
