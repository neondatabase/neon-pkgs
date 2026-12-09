---
"@neon/sdk": patch
---

A response whose connection drops before its body is complete now returns a `NeonNetworkError` (`kind: "network"`, with `reason` such as `UND_ERR_SOCKET`) instead of a `NeonApiError` with the response's status and the message `terminated`.
