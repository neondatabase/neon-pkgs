# Automated-test fixtures

These files support unit, real-Neon, and deployed-Function tests. They are excluded from the published package. Manual performance fixtures live in [benchmarks/](../../benchmarks/README.md); shared test configuration lives in `../helpers/`.

| Fixture | Purpose |
| --- | --- |
| [chunks/v3.hex](chunks/v3.hex) | Fixed bytes for the current chunk format: one binary append containing `hi`. The [codec test](../unit/chunk-codec.test.ts) checks exact encoding and decoding against it. |
| [crash-worker.mjs](crash-worker.mjs) | Child process killed before or after a database commit by the [process-loss tests](../integration/storage.test.ts). |
| [seal-worker.mjs](seal-worker.mjs) | Child process killed after Object Storage publication by the [storage tests](../neon/storage.test.ts). |
| [conformance-function.mjs](conformance-function.mjs) | Authenticated launcher for the full colocated conformance, data, and integration suites. |
| [consumer-function/](consumer-function/) | Deployed server for HTTP/SSE ingress, cron, hints, webhooks, and recovery tests; its README explains the wiring. |
| [multi-instance-function.ts](multi-instance-function.ts) | Consumer bundled against independently installed tarballs for the [multi-instance tests](../neon/multi-instance.test.ts). |
| [webhook-function.ts](webhook-function.ts) | Real HTTPS receiver that validates signed webhook deliveries and exercises retries and asynchronous acknowledgements. |

`v3` names the current storage format. Its fixed sample catches encoding drift even when an encoder and decoder would still round-trip their own output. Change it deliberately alongside the format and assertions.
