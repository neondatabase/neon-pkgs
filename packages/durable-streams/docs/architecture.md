# Architecture

`@neon/durable-streams` embeds a Fetch protocol handler in an application-owned server, usually a Neon Function. Postgres is authoritative for stream generations, hot appends, manifests, producer state, and subscriptions. Object Storage holds verified sealed chunks. Realtime forwards committed append payloads to authorized live readers.

The application owns authentication, authorization, resources, maintenance scheduling, monitoring, and recovery. Constructors and imports do not provision infrastructure or run DDL. See [database initialization](migrations.md).

## Identity and transactions

Each dedicated SQL schema contains exactly one installation UUID and its migration history. Migration execution is explicit, transactionally serialized, and checks previously applied checksums. An existing installation's identity is never regenerated automatically. The runtime verifies the supported storage version/migration IDs before accessing streams; schema changes are not triggered by imports or requests.

Tenant/path namespace rows serialize creation and logical deletion. Every mutation locks the namespace row first, then its active stream UUID. Stream UUIDs identify generations and are never reused. Composite foreign keys bind the active pointer to the same tenant/path. Logical deletion preserves referenced generations. With collection enabled, bounded cleanup can remove unreachable generations and empty namespace rows; creation validates that its namespace claim still exists before publication. Collection is disabled by default.

Writers use READ COMMITTED, transaction-local synchronous commit and finite statement/lock/transaction timeouts. Failures roll back; failed or ambiguous commits discard the connection and are not retried automatically. Ordinary non-TTL reads capture a coherent snapshot without locking the stream head. Sliding TTL renewal uses the locked writer path. Generation replay uses REPEATABLE READ. Replay pins are acquired under the same snapshot before SQL ends. Object I/O holds no SQL transaction, enforces its deadline, validates/releases pins, and rechecks the serving epoch before returning bytes.

Ordinary GET, long-poll, and SSE readers own their offsets. The Function keeps the active request's cursor in memory and does not persist a client resume position in Postgres. Temporary read pins contain operation/chunk IDs, serving epoch, and expiry; admission leases contain a random ID, epoch, and expiry. Neither stores a reader offset. Explicitly created [durable subscriptions](subscriptions.md) separately persist acknowledged offsets as required by that protocol.

## Frames and checkpoints

A stored frame represents one nonempty append request, including a JSON batch. Producer sequence numbers apply to the request independently of its logical JSON message count. Reads end at complete stored-frame boundaries and return the last emitted end offset. The [offset contract](offsets.md) defines generation/history validation and fork inheritance.

Received bodies and stored frames each default to 1 MiB; a replay page defaults to 2 MiB and 8192 frames. JSON normalization can increase storage length, so the stored limit is checked separately. The maximum frame must fit a replay page. See [storage and resource bounds](storage.md).

## JSON representation

Validate complete UTF-8 JSON before storage. Preserve each value's source text, including number lexemes, rather than serializing JavaScript numeric values. Top-level arrays flatten exactly one level. Store comma-terminated UTF-8 value fragments and byte-end indexes including each comma. Whitespace around top-level values may be removed; whitespace inside a value is retained. Reads combine fragments inside a single array.

For example, `[9007199254740993,[1,2]]` becomes stored bytes `9007199254740993,[1,2],` and replays as `[9007199254740993,[1,2]]`. JSON numbers beyond JavaScript's precision remain intact on the wire. POST `[]` is rejected; PUT `[]` creates an empty stream. Binary streams never pass through text decoding.

## Producer and lifecycle semantics

The stream lock protects producer validation, append insertion, tail and sequence changes, optional closure, and the change outbox in one commit. While the stream is open, retrying an accepted producer tuple returns deduplicated success without another append. Once closed, only the exact closing tuple returns deduplicated success; all other appends return 409 with `Stream-Closed: true`, as required by the upstream protocol. Producer state persists with its stream generation. Stream-Seq is scoped to the stream and compared bytewise; producer deduplication precedes its regression check. A closing tuple can be retried even with different body bytes.

Creation is serialized even for a previously absent path. A matching repeated PUT does not append its initial body again. Logical delete/expiry clears the active namespace pointer, retains the previous generation, and writes a durable lifecycle change. Recreating the URL creates a fresh UUID, producer namespace, and ETag identity.

Expiry uses the database clock under the path/stream locks. Successful GET on a TTL stream renews access time; successful nonduplicate appends renew it. HEAD does not renew. Absolute expiry never moves. A live request renews TTL once when it begins, as specified by the pinned protocol; notifications, heartbeats, and background replay do not extend it. Generation reads recheck expiry with the database clock. HEAD and absolute-expiry behavior are the same across read modes.

## Change delivery

Creation, append, closure, deletion, and expiry atomically write an outbox record keyed by stream UUID and stream-local change version. Duplicate writes add no record. Subscription dispatch consumes a record only when its durable fan-out progress commits. Maintenance also prunes changes for tenants without subscriptions under the registration lock, independently of physical object collection. See [subscriptions](subscriptions.md).

Live delivery starts with authorization and durable catch-up, then forwards contiguous committed Realtime payloads. Gaps, sealing, replacements, and reconnects use durable replay. Requests keep their original stream UUID and release watches and admission on termination. See [Realtime delivery](realtime.md) and [lifecycle ownership](lifecycle.md).
