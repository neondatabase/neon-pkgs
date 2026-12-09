---
"@neon/sdk": major
---

`storage.objects.get` returns the object as a `ReadableStream<Uint8Array>` once the response headers arrive, instead of buffering it into a `Blob`; use `new Response(stream).arrayBuffer()` to buffer a small object. `requestTimeoutMs` now bounds the call only until the headers arrive, and the call's `signal` also cancels the stream. Reading rejects with a `NeonNetworkError` if the connection drops, or a `NeonAbortError` if `signal` fires.
