# @neon/effect

## 0.6.5

### Patch Changes

- Updated dependencies [0aeb33d]
  - @neon/sdk@8.1.2

## 0.6.4

### Patch Changes

- Updated dependencies [a8e6d48]
  - @neon/sdk@8.1.1

## 0.6.3

### Patch Changes

- Updated dependencies [26bce2e]
- Updated dependencies [b10bdf0]
  - @neon/sdk@8.1.0

## 0.6.2

### Patch Changes

- Updated dependencies [6163211]
  - @neon/sdk@8.0.2

## 0.6.1

### Patch Changes

- Updated dependencies [aaedecf]
  - @neon/sdk@8.0.1

## 0.6.0

### Minor Changes

- cccecff: Add `step` to Loki range queries in `neon.logs.loki.queryRange({ step })` and the `logs.loki.queryRange` tool. `LokiQueryRangeResponse.data` is now a union of `streams` and `matrix` results, with histogram series typed as `LokiMetricSeries`; check `data.resultType` (`result.data.data.resultType` for tool results) before reading `stream` or `metric` labels.

### Patch Changes

- Updated dependencies [cccecff]
  - @neon/sdk@8.0.0

## 0.5.20

### Patch Changes

- Updated dependencies [bee0bd2]
  - @neon/sdk@7.24.1

## 0.5.19

### Patch Changes

- Updated dependencies [77b736a]
  - @neon/sdk@7.24.0

## 0.5.18

### Patch Changes

- Updated dependencies [7596337]
  - @neon/sdk@7.23.1

## 0.5.17

### Patch Changes

- Updated dependencies [e05a45a]
- Updated dependencies [a494710]
- Updated dependencies [4b3e668]
- Updated dependencies [9149ca9]
- Updated dependencies [c3f03ac]
  - @neon/sdk@7.23.0

## 0.5.16

### Patch Changes

- 553e34e: When a mutation's wait for its operations times out, the error now names the project, branch, and compute, lists the operations still running, and says to wait for them to finish and check the current state before retrying.
- Updated dependencies [e3645e3]
- Updated dependencies [553e34e]
  - @neon/sdk@7.22.0

## 0.5.15

### Patch Changes

- Updated dependencies [3d6015a]
  - @neon/sdk@7.21.0

## 0.5.14

### Patch Changes

- Updated dependencies [6cc611d]
  - @neon/sdk@7.20.0

## 0.5.13

### Patch Changes

- Updated dependencies [de832d2]
  - @neon/sdk@7.19.1

## 0.5.12

### Patch Changes

- 6c4c05a: API errors now carry `cfRay`, the Cloudflare Ray ID from the response's `CF-Ray` header. It is the only id on an error Cloudflare returned itself, such as a 524 timeout; quote it, with `requestId` when present, in support requests. When the error body has no `request_id`, `requestId` now reads the `X-Neon-Ret-Request-Id` header the Neon API sends, then falls back to `X-Request-Id` as before.
- Updated dependencies [6c4c05a]
  - @neon/sdk@7.19.0

## 0.5.11

### Patch Changes

- Updated dependencies [8e50f04]
- Updated dependencies [cae02f7]
  - @neon/sdk@7.18.0

## 0.5.10

### Patch Changes

- 9329f5b: When a mutation waits for its operations and one ends `failed`, `error`, or `cancelled`, the error now names the project the operation ran on, plus its branch and compute when it has them. It also says the change may be partly applied, and says to wait for the project's other operations to finish and check the current state before retrying.
- Updated dependencies [9329f5b]
  - @neon/sdk@7.17.1

## 0.5.9

### Patch Changes

- Updated dependencies [489e3be]
  - @neon/sdk@7.17.0

## 0.5.8

### Patch Changes

- Updated dependencies [6222fd0]
  - @neon/sdk@7.16.0

## 0.5.7

### Patch Changes

- Updated dependencies [3471479]
- Updated dependencies [8aa3363]
- Updated dependencies [bf0da21]
  - @neon/sdk@7.15.0

## 0.5.6

### Patch Changes

- Updated dependencies [2fe06c0]
  - @neon/sdk@7.14.3

## 0.5.5

### Patch Changes

- Updated dependencies [dfc9ebe]
  - @neon/sdk@7.14.2

## 0.5.4

### Patch Changes

- Updated dependencies [804880e]
  - @neon/sdk@7.14.1

## 0.5.3

### Patch Changes

- Updated dependencies [3f196cb]
  - @neon/sdk@7.14.0

## 0.5.2

### Patch Changes

- 210bf07: `toNeonEffectError` maps errors thrown by another copy of `@neon/sdk` to their tagged classes instead of rethrowing them as defects, so `@neon/effect` composes with libraries that resolve a different SDK version.

## 0.5.1

### Patch Changes

- Updated dependencies [1c31581]
  - @neon/sdk@7.13.1

## 0.5.0

### Minor Changes

- e1d1541: Export `toNeonEffectError`, the mapping from `@neon/sdk` errors to tagged errors, for use as the `catch` of `Effect.tryPromise` around promise-based SDK calls.

## 0.4.1

### Patch Changes

- Updated dependencies [bc669f5]
  - @neon/sdk@7.13.0

## 0.4.0

### Minor Changes

- 3046aec: Add Neon incident reporting from neonstatus.com: `listNeonIncidents()` and `neon.incidents.list()` in `@neon/sdk` (also on the `@neon/effect` client), the `list_incidents` tool (`incidents.list`) in `@neon/tools`, and the `neon incidents` command. None of them need a Neon credential.

### Patch Changes

- Updated dependencies [3046aec]
  - @neon/sdk@7.12.0

## 0.3.2

### Patch Changes

- Updated dependencies [53516b8]
  - @neon/sdk@7.11.0

## 0.3.1

### Patch Changes

- Updated dependencies [a564258]
  - @neon/sdk@7.10.0

## 0.3.0

### Minor Changes

- 30e938a: Add `neon.organizations`: `get`, `members.list|get|update|remove`, `invitations.list|create`, `spendingLimit.get|set|delete`, and `apiKeys.list|create|revoke` for organization API keys. Every method takes `orgId` and defaults to the client's `orgId`. `@neon/tools` publishes them as `organizations.*` tools, with approval required for every write, and `@neon/effect` streams `organizations.members.list`.

### Patch Changes

- Updated dependencies [30e938a]
  - @neon/sdk@7.9.0

## 0.2.6

### Patch Changes

- Updated dependencies [9288206]
  - @neon/sdk@7.8.2

## 0.2.5

### Patch Changes

- Updated dependencies [891072b]
  - @neon/sdk@7.8.1

## 0.2.4

### Patch Changes

- Updated dependencies [f4b216f]
  - @neon/sdk@7.8.0

## 0.2.3

### Patch Changes

- Updated dependencies [9b8d302]
  - @neon/sdk@7.7.0

## 0.2.2

### Patch Changes

- Updated dependencies [207d650]
  - @neon/sdk@7.6.1

## 0.2.1

### Patch Changes

- Updated dependencies [d7b777c]
  - @neon/sdk@7.6.0

## 0.2.0

### Minor Changes

- c745d8e: Add `neon.projects.count()`, which returns the number of active projects in the organization without paging through `projects.list()` (`GET /projects/count`, beta). It takes `{ org_id? }` and defaults to the client's `orgId`. `@neon/tools` publishes it as the `projects.count` selector (`count_projects`), and `@neon/effect` exposes it as an `Effect<number>`.

### Patch Changes

- Updated dependencies [c745d8e]
- Updated dependencies [d23ace5]
  - @neon/sdk@7.5.0

## 0.1.5

### Patch Changes

- Updated dependencies [8b0e72b]
- Updated dependencies [cb6a151]
  - @neon/sdk@7.4.0

## 0.1.4

### Patch Changes

- Updated dependencies [0cee585]
  - @neon/sdk@7.3.0

## 0.1.3

### Patch Changes

- Updated dependencies [5f572b6]
  - @neon/sdk@7.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [025988c]
  - @neon/sdk@7.1.0

## 0.1.1

### Patch Changes

- Updated dependencies [d1ddfe5]
  - @neon/sdk@7.0.1

## 0.1.0

### Minor Changes

- 4ffd4eb: New package: Effect v4 bindings for `@neon/sdk`. Every client method returns an `Effect`, paginated lists return a `Stream`, SDK errors are tagged for `Effect.catchTag`, and interrupting a fiber cancels the request. Provide the client with `layer(config)` or `layerConfig`, or create one with `make(config)`.
