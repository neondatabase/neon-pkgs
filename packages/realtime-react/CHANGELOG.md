# @neon/realtime-react

## 0.3.0

### Minor Changes

- aaa2980: Add raw on-demand subscriptions and parent-bound subset reads. Subscribe with `mode: "on-demand"` to receive keyed changes without a full initial download, then call `readSubset()` to merge authorized data as needed. Read results include the original row count and final row before newer changes are replayed. Cancellation, resets and subscription cleanup settle outstanding reads; shared automatic renewal also supports this mode.

  The SDK now requires a proxy serving `neon.realtime.v4`, for eager subscriptions too. Deploy the compatible proxy before upgrading the SDK. Existing versioned schema exports retain their original contracts.

  Multiplexed on-demand subscriptions allocate finite-read IDs in dispatch order, preserving independent read queues without disconnecting their shared connection.

  Outstanding subset reads reject immediately when parent row parsing fails, without waiting for the server to acknowledge unsubscription or closing other subscriptions on the shared connection.

  React and TanStack integrations require core `^0.3.0` at this protocol compatibility boundary. Their minor releases keep existing 0.2-core installations on compatible adapter versions.

  Reject detached subset reads even when malformed-frame error handling throws.
  Epoch resets mark invalidated reads retryable so callers can issue a fresh read;
  closure invalidations remain non-retryable and reads are not retried automatically.
  Sealed-subset validation errors name the invalid field without echoing credentials.

### Patch Changes

- 27f64ff: Docs: say where the Realtime endpoint URL and `db` come from. README examples use the endpoint URL instead of a `wss://live.neon.tech/...` placeholder and explain `db`, the `url` TSDoc notes that an `https:` URL is also accepted, and the `@neon/realtime` README lists its runtime dependencies.
- 1c71dec: Add optional automatic renewal to raw and materialized subscriptions. Supply an application-owned `sealer.seal` callback, then call `subscription.autoRenew()` to schedule renewal before expiry and retry temporary failures. Stopping renewal or closing the subscription cancels pending sealing work and ignores late results; manual `renew()` remains available.

  React, TanStack DB and trusted server subscriptions now delegate scheduling to the shared subscription layer. React and TanStack keep their existing `refreshQuery` options and retain the newest sealed query across subscription restarts. Their minimum `@neon/realtime` peer version in this release is 0.3.0.

- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [2a8cddc]
- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [84cb577]
- Updated dependencies [84cb577]
- Updated dependencies [27f64ff]
- Updated dependencies [080d984]
- Updated dependencies [aaa2980]
- Updated dependencies [1c71dec]
  - @neon/realtime@0.3.0

## 0.2.0

### Minor Changes

- 27f8fd0: Preserve server order in core materialized subscriptions and React, including
  incremental row moves, without changing `subscribe()` or `useLiveQuery()` call
  signatures. Validate ordered patches before installing materialized results, and
  expose a baseline plus its queued updates as one materialized snapshot.

  This is a breaking upgrade at the 0.2.0 compatibility boundary:

  - Upgrade `@neon/realtime` and any official adapters used by the application
    together to 0.2.0. The adapters now require core `^0.2.0`.
  - Connections and reconnects now require `neon.realtime.v2`, with no v1 fallback.
  - Custom raw consumers must handle the new `LiveQueryChange` variant
    `{ type: "move", rowId: string, afterRowId: string | null }`. It moves an
    existing row immediately after its predecessor, or to the head for `null`,
    without a row payload. Apply contents first, then moves in received order;
    stage and validate each complete batch before exposing the result.
  - TanStack DB collections continue to synchronize membership and values as an
    unordered keyed collection and ignore moves. Collection iteration does not
    preserve server order, including for `ORDER BY`/`LIMIT` queries; use a TanStack
    local query to establish order, or core/React to preserve the server sequence.

### Patch Changes

- Updated dependencies [27f8fd0]
- Updated dependencies [83d1b99]
- Updated dependencies [4a020a0]
- Updated dependencies [35b7679]
  - @neon/realtime@0.2.0

## 0.1.1

### Patch Changes

- 5216b7d: Infer live rows from the sealed query instead of weakening the result type to accept incompatible initial data or refresh callbacks.
- Updated dependencies [7f758b9]
- Updated dependencies [5216b7d]
  - @neon/realtime@0.1.1

## 0.1.0

### Minor Changes

- Promote the Neon Realtime SDK packages to 0.1.0 for the beta release.

### Patch Changes

- Updated dependencies
  - @neon/realtime@0.1.0

## 0.0.3

### Patch Changes

- f3d92b8: Add `useRealtimeClient()` to access the client from the nearest `RealtimeProvider`.
- b3cce2b: Unify raw query results under `onUpdate()` with `rows` and `changes` events. Complete-row results now remain `live`, `connecting` represents active synchronization, and `stale` is reserved for an expired capability awaiting renewal.
- Updated dependencies [b3cce2b]
- Updated dependencies [264c4fa]
  - @neon/realtime@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies [c4a6fce]
  - @neon/realtime@0.0.2

## 0.0.1

### Patch Changes

- fee6b6a: Initial release of the Neon Realtime SDK packages.
- Updated dependencies [fee6b6a]
  - @neon/realtime@0.0.1
