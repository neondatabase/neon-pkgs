# Documentation

Start with [using the library](../README.md). These guides describe the current implementation; development and test commands live in [CONTRIBUTING.md](../CONTRIBUTING.md).

| Guide | Covers |
| --- | --- |
| [Architecture](architecture.md) | Ownership, transactions, JSON, producers, and client checkpoints |
| [Storage](storage.md), [block format](blocks.md) | Sealing, verified ranges, buffering, and memory bounds |
| [Offsets](offsets.md), [forks](forks.md) | History identity, frame boundaries, and inherited prefixes |
| [Realtime](realtime.md), [lifecycle](lifecycle.md) | Live payloads, reconciliation, and resource ownership |
| [Subscriptions](subscriptions.md) | Registration, acknowledgements, leases, keys, and webhooks |
| [Initialization](migrations.md) | Baseline SQL and explicit migration |
| [Operations](operations.md), [recovery](recovery.md), [collection](collection.md) | Monitoring, cutover, identity fencing, and object retention |
| [Conformance](conformance.md), [qualification evidence](qualification/README.md) | Test execution, recorded snapshots, results, and limits |
