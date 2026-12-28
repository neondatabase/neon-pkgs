---
"@neon/ai-sdk-provider": minor
---

`neon()` suggests `amazon-ergo-1-0`. The model accepts only one fixed value each for `temperature`, `topP`, `frequencyPenalty`, and `presencePenalty`, so the provider drops them and reports each in `result.warnings`.
