---
"@neon/ai-sdk-provider": patch
---

Gemini models no longer fail with `Gemini models only support one system prompt.` when a call passes the `system` option together with system messages, or several system messages: the provider joins them into one for Gemini ids.
