# Committed Realtime payload delivery

Neon Realtime carries committed append bytes to the consumer's Function after authentication, authorization, UUID resolution, and initial durable replay. Postgres and sealed Object Storage remain the source for catch-up and recovery. Realtime delivery is not part of the append commit or acknowledgment.

The native adapter identifies its shared Realtime client as `durable_streams` through
optional connection metadata. This attributes Realtime connections and subscriptions
to this library; it does not count stream writes, historical replay, or Object Storage I/O.

The native adapter uses this raw subscription, with `materialize: false`:

```sql
SELECT stream_id, start_offset, end_offset, payload, message_ends
FROM <schema>.appends
WHERE stream_id = $1::uuid AND end_offset > $2
```

The UUID is authorized before subscribing. The query has no ordering, join, limit, or aggregation. A separate small tenant/UUID head view supplies the committed tail, change version, closure, and deletion. That existing head query also has no ORDER BY. A shared installation view binds Realtime to the installation UUID, serving epoch, active state, environment, and object-store identity pinned by the Postgres runtime. A cloned database can contain the same stream UUID; UUID matching alone cannot establish that binding.

## Contiguous delivery and recovery

The Function indexes unordered rows by durable start offset, validates offset arithmetic and JSON message indexes, discards acknowledged duplicates, and emits only a contiguous prefix through the known committed head. Conflicting, overlapping, foreign, or malformed rows invalidate the window. The head watermark also pairs a final append with its atomic close. EOF requires all bytes through the final tail, including pages supplied by durable replay.

Subscribe readiness always triggers an authoritative replay recheck. This covers appends between catch-up and subscription, and snapshots delivered before the raw callback attaches. Replacement snapshots, disconnects, identity changes, missing payloads, removed rows, buffer overflow, or gaps trigger durable replay before a fresh window is trusted. SDK move events do not change durable ordering. Fork history comes from replay; the child live view contains only the child's new appends.

Lifecycle and installation validation use a coalesced SQL check per watched generation, by default every second during payload delivery. The interval is configurable from 100 ms to 60 seconds. Lost head notifications also have a coalesced five-second SQL fallback. SQL validation and replay errors fail the live request closed. Database-clock expiry deadlines are mapped conservatively to monotonic elapsed time; Realtime activity never renews TTL. Authentication expiry, cancellation, shutdown, and bounded SSE rotation still end the request.

Recovery activation refuses unexpired live-reader leases from earlier serving epochs. A fenced reader can release its own random lease without validating the obsolete epoch. Operators must still stop ingress, workers, and old runtimes before an in-place rollback, which can restore an older epoch. Previously queued response bytes remain ordinary in-flight network data.

## Resource bounds

Each reader defaults to 2 MiB and 256 pending frames. Overflow unsubscribes and catches up from its durable cursor. Each raw view expires after ten seconds, then replays and rebases its fixed lower-offset predicate. These limits are configurable with `maxBufferedBytes`, `maxBufferedFrames`, and `payloadWindowMs`; the latter is bounded from 100 ms to 60 seconds. Raw subscriptions avoid the SDK retaining an ever-growing materialized append result. They do not cap the bytes in one transport message or establish a server-side throughput limit. SDK decoding and transient batches need additional memory beyond the retained buffer; the adapter rejects batches over 4,096 row changes after receipt. Capacity qualification must include this transient cost.

Backpressure permits one bounded encoded fragment in the response queue; its verified source page stays reserved until drained or canceled. A paused reader does not retain an unbounded history of payload events; it catches up from Postgres/Object Storage after invalidation. Cancellation closes watches immediately, while local admission and the database lease remain held until already-issued replay/validation work settles. This also bounds detached work during cancellation storms. Shutdown includes that work in its bounded drain. Consumer-supplied pools and object adapters must enforce finite I/O deadlines. The notifier and pool remain consumer-owned. Custom notifiers without `watchAppends` continue to use head notifications and durable replay.

## HTTP delivery

Long-poll defaults to 25 seconds. SSE emits data/control pairs, base64 for binary types, text with each line framed, 15-second heartbeat comments, and a 60-second rotation. A checkpoint follows its complete data event. EOF waits for the final contiguous durable offset. An interrupted event resumes from the preceding completed checkpoint.

The default local live-reader limit is 80; installation-wide SQL admission also defaults to 80. Size both alongside the account's Function invocation quota. See [operations](operations.md) and [conformance](conformance.md).

Text and JSON SSE use UTF-8 regardless of a media-type charset parameter. Invalid UTF-8 text is decoded with replacement characters; use a binary content type when exact arbitrary bytes must survive SSE. Binary SSE is base64 encoded.

Head subscriptions retry failed watches while overlapping readers remain attached, fencing callbacks from replaced watches. An idle notifier keeps its shared connection for up to 30 seconds to serve the next long-poll request; consumer-owned notifier shutdown closes it immediately. Per-reader payload windows still share head wakeups and use bounded durable replay after reconnects.
