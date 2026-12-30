---
"@neon/realtime": patch
---

Add `client.preconnect()`, which opens the WebSocket before the first subscription, so its handshake runs while the backend seals the query instead of after it. The socket closes again if nothing subscribes within 15 seconds. `RealtimeClient` implementations, such as test doubles, need the new method.
