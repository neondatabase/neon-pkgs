# Durable Streams development

Follow the root [AGENTS.md](../../AGENTS.md) and this package's [CONTRIBUTING.md](CONTRIBUTING.md). This is `@neon/durable-streams`, an embeddable library prepared for public npm distribution. Consumers own infrastructure, identity, scheduling, and recovery. Keep README content user-facing and development instructions here or in CONTRIBUTING.md. Keep Apache-2.0 and Databricks, Inc. copyright.

Use workspace dependencies (`workspace:*`), shared catalog versions, tsdown, Biome, and Changesets. The named Vitest 4 catalog is required by the unchanged pinned upstream conformance suite. No compatibility with superseded development schemas, offsets, or object formats is required; use fresh owned disposable state. Never reset another installation.

## Code map

- `src/server.ts`, `src/index.ts`: Fetch handler and public configuration.
- `src/store.ts`, `src/transaction.ts`: authoritative stream transactions and replay planning.
- `src/storage.ts`, `src/block-codec.ts`, `src/s3.ts`: publication, verification, and object I/O.
- `src/replay*.ts`, `src/chunk-cache.ts`, `src/response-body.ts`, `src/sse.ts`: pins, budgets, cancellation, and delivery.
- `src/neon.ts`, `src/live*.ts`: Realtime payloads, durable reconciliation, and reader lifecycle.
- `src/subscription*.ts`, `src/wake-token.ts`, `src/webhook.ts`: leases, acknowledgements, and delivery.
- `src/installation.ts`, `src/operations.ts`, `src/reclamation.ts`: installation identity, recovery, collection.
- `migrations/0001_*.sql` through `0004_*.sql`: four logical baseline files.
- `test/fixtures/consumer-function/`: internal deployment fixture, excluded from package contents. Its wiring guide is linked from the README; standalone application examples belong in `neondatabase/examples`.
- `test/fixtures/`, `test/helpers/`: automated-test consumers, process barriers, golden chunk bytes, and shared settings; see the fixture README.
- `scripts/`: package validation and owned real-Neon test setup/cleanup.
- `benchmarks/`: optional load/replay measurements and their instrumented fixtures, excluded from CI and package contents.

## Invariants

- Postgres is authoritative. Preserve transaction/lock discipline, producer deduplication, generation isolation, registration barriers, and atomic acknowledgements. Never retry an ambiguous commit automatically.
- Realtime carries committed bytes after authorization and initial durable replay. Keep SQL simple and unordered with an authorized UUID and lower-offset predicate. Order/deduplicate/check continuity in the Function; replay gaps, replacements, sealing, reconnects, and lifecycle changes. EOF follows final contiguous bytes. Attribute latency only with matched evidence.
- Offsets identify history: lexical ordering, canonical zero, inherited fork prefixes, and rejection of abandoned restored history. Sealed per-frame lengths and JSON indexes belong in object blocks, not permanent per-append SQL rows/arrays.
- Upload/read-back verification happens outside transactions. Publish verified metadata and delete the exact staging range atomically, guarded by claim identity, serving epoch, and deadline. Retain reader/fork/subscription references during collection.
- Verify selected blocks and exact HTTP ranges before ordinary response headers. Emit an SSE checkpoint only after its full data event. Preserve numeric lexemes, UTF-8, JSON/newline framing, and binary/base64 behavior.
- Bound queues, caches, buffers, and admission. Keep ownership explicit and delivery demand-driven. Cancellation, expiry, rotation, shutdown, and late callbacks must release resources without reviving closed work. Server shutdown leaves consumer-owned clients open.
- Prefer tagged unions and pure lifecycle transitions around authoritative SQL. Do not add XState or a second persisted workflow journal; see `docs/lifecycle.md`.
- Imports/constructors never provision or execute DDL. Recovery/adoption/collection use trusted operator paths. Verify every reachable sealed object during recovery. Branch cloning alone does not prove historical object recovery.

## Validation and finishing

Default `test:ci` is offline; all database/Realtime/Object Storage checks use actual Neon. Follow CONTRIBUTING.md's commands and gate selection. Protocol changes require all 338 upstream cases with subscriptions and collection enabled, in addition to focused regressions. Storage/SQL/live changes require affected Neon and integration fixtures; lifecycle/deployment changes require packed consumer, Function, hints, and recovery checks. Preserve upstream assertions, samples, and deadlines.

Serialize builds, tarball preparation, and bundling that share `dist/`. Check packed declarations with the root consumer compile (`skipLibCheck: false`), not just source typechecks. Never commit generated `dist/`, credentials, test ledgers, or raw reports. Record exact ownership before allocating resources; clean up after failure. Missing credentials must fail required gates.

Keep generated qualification reports in ignored `qualification-results/` and CI artifacts. Link runs/artifacts from PRs; do not add historical report directories under `docs/`. The multi-instance suite tests the current build across independent consumers and does not establish cross-version compatibility. When editing baseline SQL, update `MIGRATION_CHECKSUMS` in `src/migrations.ts`; the unit gate verifies these bundled serving receipts against the SQL bytes. Keep the fixed `test/fixtures/chunks/v3.hex` sample and its codec assertions together when intentionally changing the current object format.

Preserve unrelated edits. Stage only task files. Follow the workspace release process; registry publication requires an explicit release request. The reserved npm `0.0.0` is the Changesets baseline; the initial patch produces implementation release `0.0.1`, matching the Function template. Never republish the placeholder version.
