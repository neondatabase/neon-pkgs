# @neon/realtime-drizzle

## 0.3.0

### Minor Changes

- aaa2980: Add typed native subset callbacks and parent sources to server query handles.
  Drizzle callbacks receive a prebound select builder and exposed parent fields;
  Kysely callbacks use native typed column references. Each callback gets a fresh
  builder over the reserved parent relation without a database connection.

  Custom adapters can optionally supply native subset contexts; existing
  preparation-only adapters remain supported. The official adapters now require
  the core minor release containing the subset context types.

### Patch Changes

- 27f64ff: Docs: say where the Realtime endpoint URL and `db` come from. README examples use the endpoint URL instead of a `wss://live.neon.tech/...` placeholder and explain `db`, the `url` TSDoc notes that an `https:` URL is also accepted, and the `@neon/realtime` README lists its runtime dependencies.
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

- 35b7679: Send bounded SDK release-line and query-source metadata for aggregate Realtime
  usage metrics. Protocol v2 clients send one `client_info` message after `ready`
  and before subscription commands; sealed capabilities use capability v2.
  Official Drizzle and Kysely adapters identify their query source, while custom
  adapters default to the fixed `custom` category.
- Updated dependencies [27f8fd0]
- Updated dependencies [83d1b99]
- Updated dependencies [4a020a0]
- Updated dependencies [35b7679]
  - @neon/realtime@0.2.0

## 0.1.0

### Minor Changes

- Promote the Neon Realtime SDK packages to 0.1.0 for the beta release.

### Patch Changes

- Updated dependencies
  - @neon/realtime@0.1.0

## 0.0.3

### Patch Changes

- Updated dependencies [b3cce2b]
- Updated dependencies [264c4fa]
  - @neon/realtime@0.0.3

## 0.0.2

### Patch Changes

- c4a6fce: Delegate SQL and prepared-query validation to the Realtime proxy. ORM adapters now forward compiled queries without locally restricting their SQL shape, and `validateLiveSelectSql` is no longer exported from `@neon/realtime/server`.
- Updated dependencies [c4a6fce]
  - @neon/realtime@0.0.2

## 0.0.1

### Patch Changes

- fee6b6a: Initial release of the Neon Realtime SDK packages.
- Updated dependencies [fee6b6a]
  - @neon/realtime@0.0.1
