---
"@neon/ai-sdk-provider": minor
---

Accept an asynchronous getToken callback for short-lived AI Gateway bearer tokens across all model routes. Token acquisition respects request cancellation and is limited to thirty seconds, independently of inference duration. Existing static API key configuration continues to work.
