---
"@neon/realtime": minor
---

Add raw on-demand subscriptions and parent-bound subset reads. Subscribe with `mode: "on-demand"` to receive keyed changes without a full initial download, then call `readSubset()` to merge authorized data as needed. Read results include the original row count and final row before newer changes are replayed. Cancellation, resets and subscription cleanup settle outstanding reads; shared automatic renewal also supports this mode.

The SDK now requires a proxy serving `neon.realtime.v4`, for eager subscriptions too. Deploy the compatible proxy before upgrading the SDK. Existing versioned schema exports retain their original contracts.

Multiplexed on-demand subscriptions allocate finite-read IDs in dispatch order, preserving independent read queues without disconnecting their shared connection.
