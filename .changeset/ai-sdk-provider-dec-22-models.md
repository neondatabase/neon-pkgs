---
"@neon/ai-sdk-provider": minor
---

Add `gpt-6-3-astra`, `gpt-6-2-astra`, `gpt-6-2-sol`, `gemini-nano-banana-3`, `gemini-helium`, `glm-5-4`, `kimi-k3-1-pro-fast`, `deepseek-v4-1-flash-1017`, `deepseek-v4-1-flash-1017-fast`, and `deepseek-v4-1-flash-1214-fast` to the known model ids. The provider drops the call options the two Gemini models reject and reports each in `result.warnings`. It also drops `reasoningEffort` on `gemini-4-hydrogen` and `gemini-nano-banana-2-1`, where it used to fail with a 400.
