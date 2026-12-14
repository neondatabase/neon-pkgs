---
"@neon/realtime": minor
"@neon/realtime-react": minor
"@neon/realtime-tanstack": minor
---

Add raw on-demand subscriptions and parent-bound subset reads. Subscribe with `mode: "on-demand"` to receive keyed changes without a full initial download, then call `readSubset()` to merge authorized data as needed. Read results include the original row count and final row before newer changes are replayed. Cancellation, resets and subscription cleanup settle outstanding reads; shared automatic renewal also supports this mode.

The SDK now requires a proxy serving `neon.realtime.v4`, for eager subscriptions too. Deploy the compatible proxy before upgrading the SDK. Existing versioned schema exports retain their original contracts.

Multiplexed on-demand subscriptions allocate finite-read IDs in dispatch order, preserving independent read queues without disconnecting their shared connection.

Outstanding subset reads reject immediately when parent row parsing fails, without waiting for the server to acknowledge unsubscription or closing other subscriptions on the shared connection.

React and TanStack integrations require core `^0.3.0` at this protocol compatibility boundary. Their minor releases keep existing 0.2-core installations on compatible adapter versions.

Reject detached subset reads even when malformed-frame error handling throws.
Epoch resets mark invalidated reads retryable so callers can issue a fresh read;
closure invalidations remain non-retryable and reads are not retried automatically.
Sealed-subset validation errors name the invalid field without echoing credentials.
