---
"@neon/ai-sdk-provider": patch
---

Gemma models no longer fail with `Conversation roles must alternate user/assistant/user/assistant/...` when a system message is not the first message, or when a call has several: the provider joins them into one system message at the start for Gemma ids.
