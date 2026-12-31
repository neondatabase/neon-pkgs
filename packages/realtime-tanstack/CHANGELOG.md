# @neon/realtime-tanstack

## 0.4.0

### Minor Changes

- 985357d: Support `syncMode: "on-demand"` collections with application-owned `sealSubset`
  transport. Load TanStack-planned subsets, complete loads after their collection
  commits are queryable, and handle cancellation, reuse and reset recovery while
  preserving the existing parent refresh callback and optimistic write handling.
- 985357d: Add the optional tanstackParsers client preset to preserve PostgreSQL bigint
  precision and temporal text in TanStack DB collections. Compile subset demand
  to parameterized PostgreSQL expressions without database helper functions.
  Document native comparison semantics and their collation and representation limits.
- 985357d: Add server-side TanStack demand validation and subset sealing, with an optional
  application policy hook, typed shared-endpoint composition and parameterized
  reads evaluated using native PostgreSQL operators and collations. Deploy the
  matching on-demand Realtime backend before loading subsets. The collection loading
  integration ships in the same release.
- aaa2980: Add raw on-demand subscriptions and parent-bound subset reads. Subscribe with `mode: "on-demand"` to receive keyed changes without a full initial download, then call `readSubset()` to merge authorized data as needed. Read results include the original row count and final row before newer changes are replayed. Cancellation, resets and subscription cleanup settle outstanding reads; shared automatic renewal also supports this mode.

  The SDK now requires a proxy serving `neon.realtime.v4`, for eager subscriptions too. Deploy the compatible proxy before upgrading the SDK. Existing versioned schema exports retain their original contracts.

  Multiplexed on-demand subscriptions allocate finite-read IDs in dispatch order, preserving independent read queues without disconnecting their shared connection.

  Outstanding subset reads reject immediately when parent row parsing fails, without waiting for the server to acknowledge unsubscription or closing other subscriptions on the shared connection.

  React and TanStack integrations require core `^0.3.0` at this protocol compatibility boundary. Their minor releases keep existing 0.2-core installations on compatible adapter versions.

  Reject detached subset reads even when malformed-frame error handling throws.
  Epoch resets mark invalidated reads retryable so callers can issue a fresh read;
  closure invalidations remain non-retryable and reads are not retried automatically.
  Sealed-subset validation errors name the invalid field without echoing credentials.

- 985357d: Export `createRealtimeClient` with TanStack DB parser defaults. Custom parser entries override the defaults, and the client identifies the TanStack DB integration in connection metadata.

### Patch Changes

- 985357d: Match TanStack's zero length for null text and its full true/false boolean text
  when compiling concatenation predicates for on-demand subset reads.
- 985357d: Compile zero-argument TanStack concat expressions to empty PostgreSQL text so
  valid subset demand executes successfully.
- 985357d: Keep on-demand collections synchronized when the authorized parent removes a row
  that has never been cached locally. Eager collections retain strict removal validation.
- 985357d: Preserve PostgreSQL parameter inference for literal membership filters and treat backslashes literally in TanStack LIKE/ILIKE patterns, including trailing backslashes.
- 985357d: Settle a cancelled queued demand without waiting for an unrelated finite read, while preserving read order and completion after accepted writes become queryable.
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

## 0.3.2

### Patch Changes

- 13adb7a: Check collection keys against each Realtime update's final state. An update in which rows exchange the values `getKey` reads, such as one that renumbers rows, no longer fails with "upserted an existing key"; only a key that two rows still own after the whole update is rejected. Each update's work is now proportional to its changes rather than to the collection's size.
- Updated dependencies [13adb7a]
- Updated dependencies [2596459]
  - @neon/realtime@0.2.2

## 0.3.1

### Patch Changes

- 19590ae: Fix two collection lifecycle bugs.

  - A collection that restarts after cleanup, or reloads, subscribes with the newest sealed query `refreshQuery` returned. It used to subscribe with the query it was created with, which had often expired by then, so the new run started with a rejected subscription and an extra `refreshQuery` call.
  - `utils.awaitTxId()` waits for the collection to start syncing, within the same timeout, instead of throwing "Realtime collection is not syncing" when nothing has observed or preloaded the collection yet. It does not start synchronization itself. If subscription setup fails, pending and later waits reject with that failure instead of hanging.

  The README now covers restarts and expired queries, and notes that TanStack DB apps don't need `RealtimeProvider`.

- Updated dependencies [f7f9c91]
- Updated dependencies [b4aad99]
- Updated dependencies [19590ae]
- Updated dependencies [d05fdbd]
- Updated dependencies [c628765]
- Updated dependencies [c0ad38d]
- Updated dependencies [71a7fdb]
  - @neon/realtime@0.2.1

## 0.3.0

### Minor Changes

- 8e45ff1: Support TanStack DB 1.0 RC and its separate collection status and health
  lifecycles. Recoverable Realtime interruptions now appear in
  `health.failureReason`, while terminal failures retain ready rows and appear in
  `health.error`.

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
