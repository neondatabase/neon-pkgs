---
"@neon/ai-sdk-provider": minor
---

`neon()` suggests `amazon-ergo-1-0`. The provider drops `temperature`, `topP`, `frequencyPenalty`, and `presencePenalty` for it, which the model rejects, and reports each in `result.warnings`.
