# Stream collection and provider-owned recovery

The library collects chunks and metadata that current streams, forks, subscriptions, and readers no longer need. Historical database/object recovery belongs to Neon or the consumer's matching backup system. Collection is disabled by default. Enabling it preserves the current-data safety barriers below.

## Stream offsets and database history

A fork at an old Durable Streams offset uses the source stream's existing history. Collection does not trim an existing stream's prefix. A deleted parent with surviving forks retains the generation and sealed bytes needed by those forks. Those references remain valid without a database-history grace period. The collector conservatively retains the parent's chunks while any descendant needs the generation.

A database point-in-time restore is different: it can bring a previously deleted generation back into the database. The storage provider or a matching backup must make that restored generation's original object keys/bytes available again, including objects deleted after the recovery point. An immutable key prevents overwrites; it does not recover a deleted object by itself.

Collection-enabled historical restore requires coordinated object recovery or matching backups. Verify this capability for the deployment before deleting objects that a database restore could reference. Branch/reset inheritance alone does not prove that deleted historical keys are recoverable. Keep collection disabled when the recovery policy depends on unverified object history.

Ordinary reader positions remain client-owned. Replay means serving stream bytes from a supplied offset; its temporary GC pins record chunk IDs and expiries, not consumer positions. Live admission leases also contain no offsets. Named durable subscriptions persist their explicit acknowledgement state as defined by the subscription protocol.

## Eligibility and active readers

Retirement requires a deleted or expired generation, no active namespace pointer, zero live fork references, and completed ancestor-edge cleanup. Fork acquisition and retirement serialize on the stream locks. A deleted HOT parent retained by a live descendant can still seal its bytes normally. No candidate can acquire a new reference after retirement.

A sealed replay plan acquires shared chunk locks in deterministic order under its SQL snapshot, rejects retired manifests, and persists expiring replay pins before committing. The collector takes the matching exclusive chunk locks. Pins also cover partial-fork preparation; direct Realtime payload delivery needs no object pin, but durable gap/catch-up replay does. Object downloads never hold SQL transactions open.

Materialization has a finite monotonic deadline, defaults to 60 seconds, and is bounded to 300 seconds. Database-clock replay pins last 315 seconds. Reads check the deadline after downloads, pin release, final serving validation, and body formatting. Expired work fails closed. A collector cannot delete an object while its pin is valid, and chunk cleanup drains expired pins in batches of at most 128 before deleting their parent row.

## Uploads, deletion, and inventory

Before each upload, the worker registers the exact immutable key, digest, and size under the current FROZEN claim. Retirement fences publication by changing that claim. An external upload already in flight can still complete; its object becomes a safe orphan, not a new reference to a dead generation. Every published object is downloaded and verified before local payloads are discarded.

Once a chunk is retired and no valid reader pin remains, object deletion is eligible on the next bounded collection pass. There is no application PITR delay. Random expiring delete claims preserve exact-key retry identity after an ambiguous response; repeated deletion is idempotent and stale claims cannot finalize replacement work.

Inventory scans only `v1/<installation UUID>/`, in bounded pages of at most 128. A listing alone never authorizes deletion: unknown objects are decoded and validated outside SQL, then checked against live manifests under the stream/chunk retirement locks. Invalid envelopes are quarantined. A late resumed upload is rediscovered even after its earlier deletion receipt has been pruned. Failed work backs off for five seconds; completed inventory scans restart after five minutes. These are work/retry bounds, not historical recovery windows.

## Metadata and tokens

Persisted cursors rotate six work classes and eight metadata classes so short/cold maintenance invocations cannot starve later work. Cleanup removes completed wake snapshots, deleted subscriptions, outbox records for tenants without subscriptions, dead producers, retired chunk indexes, leaf generations, empty namespace rows, expired pins, and completed deletion receipts in bounded steps. Current/unexpired wakes, pending fan-out, subscription references, active forks, and valid pins continue to block the corresponding cleanup. Stream generations are removed leaf-first through the fork graph. Namespace creators validate that every claim survived locking before publishing a generation.

Signed wake tokens retain their purpose-separated HMAC identity after wake/subscription rows disappear, so authentic stale work still returns FENCED. Keep verification keys while supporting that contract; deliberate key removal changes the result to 401. A single bounded sequence keeps generations increasing across subscription-name pruning; serving epochs fence restored state.

## Operator configuration

Keep configuration on a trusted direct-pool operator path. Stop ingress, cold-starting runtimes, scheduled workers, and object work before a schema change or restore. Use `beginRecovery`, then configure collection with a single setting:

```ts
import { configureReclamation } from '@neon/durable-streams/operations'

await configureReclamation(directPool, { schema, token, enabled: true })
// Complete verifyRecovery/finishRecovery before deploying fresh instances.
```

Identical retries under one operation token are idempotent; conflicting settings fail. Disable collection through another stopped operation. Custom object adapters need bounded inventory, idempotent deletion, and `ChunkNotFoundError` for missing objects.

The [four-file baseline](migrations.md) installs collection structures with deletion disabled.

`inspectReclamation(pool, { schema })` reports support, enablement, and last completed inventory. Optional `includeBacklog: true` adds pending deletions, orphan candidates, quarantined objects, and `oldestRetiredAt`. There is no recovery-window/hold status. Run aggregate diagnostics on an operator pool at a measured cadence.

Recovery verifies every reachable sealed object and keeps the installation quiesced if any object or key is unavailable. See [recovery](recovery.md).
