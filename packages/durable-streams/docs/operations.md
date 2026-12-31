# Operations

The application owns deployment, admission policy, maintenance scheduling, keys, monitoring, and recovery. Use a pooled serving connection and a direct operator pool. Budget database connections and Function invocations across all installations and deployments. A request queue or platform quota does not establish sustained capacity.

## First response by symptom

| Symptom | Action |
| --- | --- |
| Append response lost or connection breaks during commit | Preserve the original producer ID/epoch/sequence and exact payload. Retry that tuple. A completed transaction deduplicates it; a rolled-back transaction accepts it once. Without a producer identity, the application must resolve an unknown outcome before blindly repeating side effects. |
| Repeated SQL timeouts or `STORAGE_BUSY` | Inspect pool waiting/active counts, database locks/load, adapter queue bounds, and maintenance backlog. Reduce concurrent work or scale within the measured envelope. Keep finite connection, transaction, and object I/O deadlines; do not replace bounded queues with unbounded retries. |
| `429` live-reader admission | Respect `Retry-After`, close idle readers, and check installation-wide live leases. Cancellation releases slots; process-loss leases expire on the DB clock. Increase limits only with Function/account and database headroom. Limits from all deployments share platform constraints. |
| Realtime disconnect, silent lag, or repeated rotations | Expect durable gap replay and bounded fallback. Check notifier errors and observed live latency. Keep raw query windows simple and unordered. Order/deduplicate by contiguous durable offsets in the Function; do not advance cursors using notification arrival order. |
| Frozen chunks or pending outbox keep growing | Confirm the correct branch's schedule trigger is invoking its authenticated endpoint. Inspect failed maintenance and oldest-work age. Append hints improve normal progress; cron remains the durable recovery mechanism. Tune bounded work/time budgets and rerun sustained load before relying on a higher input rate. |
| Subscription delivery is late | Inspect durable retry time, lease expiry, pending links, quota, and wake state. A failed delivery backs off persistently. Do not reset acknowledgment cursors or mark pending fan-out complete to clear a queue. Cron cadence is not a one-second delivery guarantee. |
| Scoped token returns `409 FENCED` | Stop using that wake identity. Claim or process the current generation through the subscription workflow. Restored epochs, completed/expired wakes, deletion, and recreation intentionally fence old work. |
| Scoped token returns `401` | Check the exact route/name, token transport, key ID, and current verification keyring. Tokens authorize scoped operations only. Never place them in query strings or logs. A deliberately revoked key makes its tokens unauthenticatable. |
| `INSTALLATION_FENCED`, binding mismatch, or unsupported migration | Keep ingress stopped. Inspect installation/schema identity against the intended branch and configured storage. Follow the baseline installation or explicit recovery procedure; do not change database bindings to make a stale process pass readiness. |
| Missing/corrupt sealed object | Stop exposing affected data and keep recovery quiesced. Restore the exact key/bytes from a trusted retained source, validate the full envelope/hash, and resume verification. Never fabricate a shorter stream, skip a frame, or mark verification complete manually. |
| Object retirement is deferred | Inspect enablement, valid replay pins, fork/subscription references, pending fan-out, retry claims, and maintenance progress. There is no application PITR hold. |
| Quarantined orphan | Inspect the immutable object/key and original upload provenance on an operator path. The collector never automatically deletes invalid envelopes. Repair an exact trusted object or resolve the foreign/corrupt object explicitly; do not clear quarantine merely to force deletion. |
| Slow reader or canceled request | Reconnect using the last durable checkpoint. The server bounds replay pages, live buffers, SQL/object queues, and live lifetimes. A late object download cannot emit after its replay deadline or expired pin. |

## Monitoring and thresholds

Export `onEvent` counters and durations, response status rates, `onError` exception classes, and the example's authenticated runtime snapshots. Redact infrastructure exceptions before logging. Hooks are observation paths and cannot change committed results. An SSE request's time to response headers does not measure its delivery lag or total lifetime.

Collect backlog and oldest-work age independently from request latency: local HOT/FROZEN bytes, frozen chunks, pending/total outbox, subscription next-work/retry times, expired claims, valid live leases/pins, oldest uncollected retirement age, and quarantined objects. `inspectReclamation(pool, { schema })` reads collection status; optional `includeBacklog: true` scans retained ledger metadata and belongs on an operator pool at a measured cadence. Alert when backlog age/size grows across several normal maintenance periods rather than using a single routed health sample as a fleet total. Set numeric alarms from the exact deployment profile and application objectives.

Verify schedule recovery by stopping hints/workers in an isolated environment and leaving durable pending work. Required CI has separate hints-without-cron and cron-without-hints checks. Do not disable both mechanisms in production while expecting unattended progress. Detailed provider metrics complement application counters; neither a successful cron sample nor a platform quota establishes availability for the complete stack.

## Keys and credentials

Persist subscription wrapping/verification keys outside the database restore timeline and include them in backup policy. All instances must share the same keyring. Rotate wrapping keys in two stages: first deploy every instance with both old and new keys while keeping the old current key, then switch the current key. This prevents a new token/ciphertext from reaching a still-serving instance that lacks its key. Retain old keys for supported recovery and authentic stale-token fencing; explicit trust revocation changes that contract to 401. Rotate the Ed25519 webhook signing key through `initializeSubscriptions({ rotateSigningKey: true, ... })` and retain historical public keys for receiver verification.

Rotate Postgres, Realtime, S3, and application credentials through the consumer's secret manager. Deploy/warm the replacement configuration, verify readiness and representative protocol operations, then revoke the old credential. Never fall back to anonymous access or a different bucket after authentication failures. The library has no dependency on a Neon management API key at runtime.

## Recovery and collection

Follow [installation and recovery](recovery.md) before restoring a database or adopting a branch. [Collection](collection.md) is an explicit stopped-operator setting and remains disabled by default. Verify that object history and external keys match the restored database before activation. Resume ingress only after fresh-instance health, replay, producer retries, and live delivery pass.
