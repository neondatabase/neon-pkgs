# Lifecycle ownership and transitions

The library uses explicit TypeScript states and transactional Postgres operations. It has no actor runtime or additional workflow journal. The Realtime payload query stays simple and unordered; contiguous byte delivery remains the responsibility of `AppendBuffer`.

## Live payload windows

A payload window is catching up, backing off, subscribing, reconciling, forwarding, or closed. The three subscription phases own a single session containing its watch and deadline timer. Leaving that session revokes its identity before closing resources. Callbacks from earlier sessions are ignored. Synchronous invalidation while obtaining a watch closes the returned handle immediately.

Closing is terminal. A late SQL replay, subscription readiness/failure, snapshot, or timer cannot allocate another watch or wake the reader. The live reader still retains its installation admission lease until in-flight replay settles. A successful subscription requires a subsequent durable reconciliation before forwarding; revision checks prevent an older SQL snapshot from clearing a newer invalidation. EOF still waits for all final contiguous bytes.

`AppendBuffer` retains its own revision and replay-required bit. These describe data validity, independently of the session lifecycle. They protect against replacement snapshots, removals during sealing, unordered batches, gaps, and capacity overflow.

## Durable subscription decisions

`subscription-state.ts` contains pure decisions for lease ownership, delivery scheduling, completion, and membership changes. SQL reads provide deadline-validity facts using the database clock while holding the existing locks. The coordinator applies each decision within that transaction. Retry scheduling and reset writes have single implementations.

A published pull wake waits for a claim without repeated delivery or wake appends. A delivered webhook waits for its scoped callback. An expired lease, replaced delivery claim, deleted subscription, or recovered wake fences late completion. Membership capacity is independent of existing members, generation identity, and explicit/glob membership.

Queue membership means an outbox change is pending: completion deletes it atomically with durable fanout progress. Pull-wake creation and its append commit together. Database checks reject ownerless leases and half-populated delivery claims.

## Replay, publication, and recovery

Nullable SQL replay joins are decoded once into either a complete Postgres frame or a complete sealed object range. Pins and materialization consume that union; they cannot treat a missing object manifest as a hot frame. Stored offsets, payload lengths, and selected frame indexes are validated before the plan is used.

Chunk maintenance obtains a typed frozen claim, prepares bytes, records immutable upload intent, uploads and verifies outside SQL, then publishes with the claim/epoch/retirement predicates. Publication and exact staging deletion remain atomic. Claim checks require ownership token and deadline together.

Recovery rows distinguish active, verifying, and verified operations in their types. The existing persisted serving-state/completion fields remain compatible with the simple Realtime identity query. Database checks require a complete operation identity when recovering and nonnegative progress. Completed-operation tokens still make activation retryable; restored serving epochs still fence old runtimes and wakes.

Stream availability, append closure, retained fork ancestry, and collection eligibility remain separate facts. Named availability helpers preserve the existing path/generation status semantics. Collection and metadata phases are named round-robin tasks with their original persisted cursor order, preserving fairness across instances.

## Why no XState dependency

After separating lifecycle ownership from payload validity and durable coordination, the local lifecycle fits in one small tagged union. Pure subscription decisions are ordinary functions. An actor runtime would add another lifecycle to operate without replacing the database locks, leases, epochs, or atomic publication protocol.

Tests cover late callbacks, cancellation, snapshot replacement, retry backoff, and terminal cleanup. See [unit cases](../test/unit/) and [qualification](qualification/README.md).
