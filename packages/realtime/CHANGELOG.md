# @neon/realtime

## 0.3.1

### Patch Changes

- ec379e0: `neon env pull`, `neon dev`, and `fetchEnv` return `NEON_REALTIME_URL` as `https://`, the same value Neon Functions get, instead of `wss://`. This release of `@neon/realtime` opens either form as `wss://`. With `@neon/realtime` 0.3.0 or earlier, an `https://` URL leaves the client in `connecting` in Chrome before 125, Firefox before 124, and Safari before 17.3: upgrade `@neon/realtime`, or change the scheme to `wss://`.

## 0.3.0

### Minor Changes

- aaa2980: Add transport-independent shared sealing helpers: `createQuerySealer` constructs
  parent/subset envelopes for application transport, and `createQueryHandler`
  dispatches validated envelopes against an authorized server query. The optional
  `@neon/realtime/hono` adapter preserves demand and live-row types through Hono RPC.
- aaa2980: Start materialized, raw or on-demand subscriptions with `client.subscribe({ sealer, ...options })` without fetching the initial sealed query yourself. The subscription returns immediately while connecting, infers its rows from `sealer.seal`, and shares its normal error, cancellation and renewal lifecycle with initial sealing. Early subset reads and manual renewals wait for sealing to finish.
- aaa2980: Add typed native subset callbacks and parent sources to server query handles.
  Drizzle callbacks receive a prebound select builder and exposed parent fields;
  Kysely callbacks use native typed column references. Each callback gets a fresh
  builder over the reserved parent relation without a database connection.

  Custom adapters can optionally supply native subset contexts; existing
  preparation-only adapters remain supported. The official adapters now require
  the core minor release containing the subset context types.

- aaa2980: Add server-side query handles that capture a parent definition, seal fresh
  parent credentials, and seal concrete subset SELECTs against that exact parent.
  Raw SQL and configured query adapters use the same parameter encoding as
  existing query sealing.
- aaa2980: Add raw on-demand subscriptions and parent-bound subset reads. Subscribe with `mode: "on-demand"` to receive keyed changes without a full initial download, then call `readSubset()` to merge authorized data as needed. Read results include the original row count and final row before newer changes are replayed. Cancellation, resets and subscription cleanup settle outstanding reads; shared automatic renewal also supports this mode.

  The SDK now requires a proxy serving `neon.realtime.v4`, for eager subscriptions too. Deploy the compatible proxy before upgrading the SDK. Existing versioned schema exports retain their original contracts.

  Multiplexed on-demand subscriptions allocate finite-read IDs in dispatch order, preserving independent read queues without disconnecting their shared connection.

  Outstanding subset reads reject immediately when parent row parsing fails, without waiting for the server to acknowledge unsubscription or closing other subscriptions on the shared connection.

  React and TanStack integrations require core `^0.3.0` at this protocol compatibility boundary. Their minor releases keep existing 0.2-core installations on compatible adapter versions.

  Reject detached subset reads even when malformed-frame error handling throws.
  Epoch resets mark invalidated reads retryable so callers can issue a fresh read;
  closure invalidations remain non-retryable and reads are not retried automatically.
  Sealed-subset validation errors name the invalid field without echoing credentials.

- 84cb577: Add forward-only paginated subscriptions over the raw on-demand API. Supply
  matching comparison and page-demand callbacks plus an application subset sealer,
  then load the first or next page with `loadNextPage()`. Rows stay live within the
  loaded range, and continuation uses the original snapshot boundary. The wrapper
  shares subscription renewal and preserves existing rows when a page fails.
  Pass `{ sealer, pageSize, ordering }` as the only argument to obtain the initial
  sealed parent automatically, or supply an existing sealed parent separately.
  Stop superseded listener deliveries when a callback starts a page load or closes
  the subscription.

  Compatibility: `RealtimeClient` now requires `subscribePaginated`. Custom client
  implementations and typed test doubles must add this method. This pre-1.0 minor
  release includes that interface extension alongside the protocol-v4 transition.

  Preserve live updates to the loaded range when a refresh failure interrupts a later page, including updates released synchronously by cancellation, so manual renewal retains current rows.

- 84cb577: Add typed declarative pagination ordering and an optional server subset sealer.
  The helpers compose with custom pagination and application-owned sealing transport,
  with PostgreSQL parity for the documented scalar types and C-collated text.
- aaa2980: Add the JSON-compatible `SealedSubset<Row>` type and publish the subset-grant schema under stable and versioned exports. Subset grants bind an exact parent and a separately parameterized complete subset query, and cannot authorize parent subscriptions or renewals. This establishes the contracts for the following query-driven sync APIs without changing existing subscriptions.

### Patch Changes

- 2a8cddc: Use native PostgreSQL UUID comparisons for declarative pagination instead of
  casting UUID columns to text. Canonical lowercase UUID strings preserve the same
  ordering on the client, while native comparisons allow leakproof continuation
  predicates to pass through PostgreSQL's security barrier. Existing pagination
  APIs, demand format and row decoding are unchanged.
- 27f64ff: Docs: say where the Realtime endpoint URL and `db` come from. README examples use the endpoint URL instead of a `wss://live.neon.tech/...` placeholder and explain `db`, the `url` TSDoc notes that an `https:` URL is also accepted, and the `@neon/realtime` README lists its runtime dependencies.
- 080d984: Make it rare for a renewal or unsubscribe to reach Realtime after the subscription's capability has expired, which made Realtime close the whole connection with `protocol_error`. Automatic refreshes now start when a third of the capability's estimated lifetime or 10 seconds remain, whichever comes first, instead of 10 seconds before expiry, and a renewal is timed from when its refresh callback started. When the SDK estimates that the capability Realtime holds has less than 5 seconds left, `renew()` opens a new subscription with the replacement instead of renewing (reported as the debug event `subscription_resubscribed_before_expiry`), and unsubscribing leaves Realtime to end the subscription at expiry, or, if a renewal already in flight is accepted and leaves enough time, unsubscribes then. With `issuedAt`, a device clock that runs ahead of Realtime's keeps renewing in place instead of resubscribing on every refresh. Sealed queries gain an optional `issuedAt` field, which keeps a freshly issued capability on a device whose clock is behind the server's from making the SDK act late; it does not help a capability that was already old when received. The 5 seconds are one shared headroom for the estimate's error and delivery time together, so a late frame remains possible when they add up past it, for example the server's clock 4 seconds ahead plus 3 seconds of delivery, and when an unsubscribe crosses Realtime ending the subscription for another reason. When Realtime reports `protocol_error` while a `renew` or unsubscribe is unanswered, the client now reconnects once and resubscribes every active subscription with its newest capability instead of ending them all. The retry is used up until Realtime accepts a `renew` or unsubscribe again; any other `protocol_error` still ends the connection.
- 1c71dec: Add optional automatic renewal to raw and materialized subscriptions. Supply an application-owned `sealer.seal` callback, then call `subscription.autoRenew()` to schedule renewal before expiry and retry temporary failures. Stopping renewal or closing the subscription cancels pending sealing work and ignores late results; manual `renew()` remains available.

  React, TanStack DB and trusted server subscriptions now delegate scheduling to the shared subscription layer. React and TanStack keep their existing `refreshQuery` options and retain the newest sealed query across subscription restarts. Their minimum `@neon/realtime` peer version in this release is 0.3.0.

## 0.2.3

### Patch Changes

- Publish the versioned capability v3 JSON schema for HPKE envelopes, including the optional `dangerously_bypass_rls` claim. This adds the schema export only; the SDK continues to emit capability v2 and use WebSocket protocol v3.
- 30ea75e: Recover when a WebSocket stops being open without reporting that it closed. Node's built-in WebSocket waits in that state until the server ends the TCP connection, which can take indefinitely.

  - The heartbeat stopped probing as soon as a ping couldn't be sent, so the client stayed disconnected while every subscription still reported `live` with stale data. A ping that can't be sent now counts as unanswered, so the client retires the socket after the heartbeat's idle and timeout periods, 30 seconds by default, and reconnects with its usual backoff.
  - A new subscription replaced such a socket without retiring it. The subscriptions that were already live were never resubscribed, so they kept stale data, and `awaitTxId()` on them could resolve for a transaction whose changes they never received. The client now retires the socket first, so every subscription resubscribes on the next one.
  - While the client reports a lost connection, a subscription or renewal started from a `connecting` callback now joins the client's scheduled reconnect instead of opening a socket of its own.

- 7223bc9: Accept optional, validated Durable Streams and TanStack DB wrapper identities in Realtime connection metadata.

## 0.2.2

### Patch Changes

- 13adb7a: Speak Realtime protocol v3, in which the server can refresh part of a live result instead of replacing all of it. There is no API change. While a refresh is pending, a query keeps showing its last complete result with status `live`; changes committed meanwhile, and their `awaitTxId()` confirmations, land together with it. Raw subscriptions receive a refresh as an ordinary atomic `changes` update: an unordered refresh removes every row it replaces before upserting, and an ordered one places its rows with moves.

  The client now offers only `neon.realtime.v3`, so it needs an endpoint that serves protocol v3. A custom WebSocket server used in tests must update: accept `neon.realtime.v3`, and send `scope: { "kind": "all" }` on every full `baseline_sync_start`.

  The unversioned `@neon/realtime/schema/realtime-protocol.schema.json` export now describes protocol v3, and a new `realtime-protocol-v3.schema.json` export aliases it. The versioned `realtime-protocol-v2.schema.json` export keeps its exact bytes, now from a frozen copy under `schema/legacy/`.

- 2596459: Declare a 128 KiB SQL limit for live-query capabilities, up from 32 KiB, to match the Realtime server once it raises its own limit. The SDK never checked SQL length at runtime: a capability is still refused locally only when its token exceeds 256 KiB, which leaves room for 128 KiB of SQL plus about 45 KiB of parameters. The frozen v1 capability schema is unchanged.

## 0.2.1

### Patch Changes

- f7f9c91: Pace automatic capability refreshes when replacement tokens remain inside the early-refresh window, including when the client clock is ahead.
- b4aad99: Ignore renewal acknowledgements for subscriptions pending detachment so unsubscribing during renewal does not fail other subscriptions sharing the connection.
- 19590ae: `QueryRefreshController` stops refreshing once its subscription is in `error` or `closed`. A failed subscription rejects every renewal, and the controller used to retry about once a second, calling `refreshQuery` (usually the app's seal endpoint) each time. `useLiveQuery` in `@neon/realtime-react` uses this controller, so it stops too.
- d05fdbd: Reset all subscription wire state before reconnect callbacks, so a state listener can safely unsubscribe another query during a disconnect.
- c628765: Do not resubscribe a live query when a stale-state listener unsubscribes or closes the client during capability replacement.
- c0ad38d: Prevent late manual capability-renewal completions from overwriting newer replacements or changing a stopped refresh controller.
- 71a7fdb: Keep a subscription connecting when an older renewal is superseded by a newer one, instead of restoring the stale state from the cancelled renewal.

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

- 83d1b99: Report the exact client version during connection setup and display non-terminal upgrade warnings from the Realtime proxy.

### Patch Changes

- 4a020a0: Decode Realtime rows with large bytea values. Values above about 3 MiB were rejected with a protocol error, because the base64 check ran as a regular expression that overflowed V8's call stack. The check now runs in linear time and accepts exactly the same canonical base64 as before, so rows up to the 4 MiB server limit decode.
- 35b7679: Send bounded SDK release-line and query-source metadata for aggregate Realtime
  usage metrics. Protocol v2 clients send one `client_info` message after `ready`
  and before subscription commands; sealed capabilities use capability v2.
  Official Drizzle and Kysely adapters identify their query source, while custom
  adapters default to the fixed `custom` category.

## 0.1.2

### Patch Changes

- acd0dd7: Support React Native clients through the package root, including runtimes without `TextDecoder` or `atob`, and allow platform-specific WebSocket construction.

## 0.1.1

### Patch Changes

- 7f758b9: Preserve sealed queries' live row types through JSON-aware RPC typing. Serialized initial data must be converted to the live row representation before being passed to the SDK; for example, restore JSON date strings to `Date` objects when the live parser returns `Date`.
- 5216b7d: Infer live rows from the sealed query instead of weakening the result type to accept incompatible initial data or refresh callbacks.

## 0.1.0

### Minor Changes

- Promote the Neon Realtime SDK packages to 0.1.0 for the beta release.

### Patch Changes

- 475adfb: Remove the 1 MiB client-side limit on incoming Realtime WebSocket messages.
- 475adfb: Remove the client-side 16 MiB limits on publications and buffered change backlogs.

## 0.0.3

### Patch Changes

- b3cce2b: Unify raw query results under `onUpdate()` with `rows` and `changes` events. Complete-row results now remain `live`, `connecting` represents active synchronization, and `stale` is reserved for an expired capability awaiting renewal.
- 264c4fa: Allow baseline syncs larger than 16 MiB by removing the client-side baseline assembly limit.

## 0.0.2

### Patch Changes

- c4a6fce: Delegate SQL and prepared-query validation to the Realtime proxy. ORM adapters now forward compiled queries without locally restricting their SQL shape, and `validateLiveSelectSql` is no longer exported from `@neon/realtime/server`.

## 0.0.1

### Patch Changes

- fee6b6a: Initial release of the Neon Realtime SDK packages.
