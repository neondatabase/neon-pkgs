# Design and operations

These contracts describe the current library. [CONTRIBUTING.md](../CONTRIBUTING.md) covers the monorepo build and actual-Neon qualification.

| Contract | Responsibility |
| --- | --- |
| [Storage](compact-storage-v2.md), [blocks](block-storage-format.md) | Hot/frozen appends, sealed manifests, verified ranges, caching, and resource bounds |
| [Offsets](offset-design.md), [forks](forks-v1.md) | History identity, replay boundaries, and shared prefixes |
| [Realtime](realtime-payload-v1.md), [lifecycle](lifecycle-design.md) | Contiguous payload delivery, reconciliation, and explicit state transitions |
| [Subscriptions](subscriptions-v1.md) | Registration, durable acknowledgements, pull wakes, and webhooks |
| [Baseline](migrations.md) | Four logical SQL files and explicit initialization |
| [Operations](operations-v1.md), [runbook](operator-runbook.md) | Installation identity, monitoring, quiescence, adoption, and recovery |
| [Collection](reclamation-v1.md), [restore drill](inplace-restore-v1.md) | Reference safety, provider-owned historical recovery, and fencing |
| [Conformance](neon-conformance-v1.md) | Full pinned protocol gate on actual Neon |

Historical qualification sections and links in imported contracts refer to their recorded standalone-repository revisions. They do not qualify this workspace build. The migration's checks and remaining limits are recorded in [qualification/migration.md](qualification/migration.md).
