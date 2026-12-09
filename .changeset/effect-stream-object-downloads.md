---
"@neon/effect": minor
---

`storage.objects.get` succeeds with a `ReadableStream<Uint8Array>` instead of a `Blob`, following `@neon/sdk`. Interrupting the Effect stops the wait for the response headers; cancel the stream to stop a download in progress. Errors while reading the stream are `@neon/sdk`'s `NeonNetworkError` and `NeonAbortError`, not the tagged classes.
