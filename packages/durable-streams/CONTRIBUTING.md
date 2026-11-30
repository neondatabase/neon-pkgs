# Developing @neon/durable-streams

Read the workspace [contributor guide](../../CONTRIBUTING.md) first. This package is an embeddable server library, not a managed Neon service. It remains private and unpublished. Runtime consumers need Node.js 20.19+ and `pg` 8; contributors use the workspace's pnpm 10.30.3 and the current Node.js 22 release (22.13+ for the test compiler; 24 for the hosted qualification toolchain).

## Build and offline checks

Run from the workspace root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @neon/durable-streams... build
pnpm --filter @neon/durable-streams test:ci --coverage
pnpm --filter @neon/durable-streams test:package
pnpm exec biome check --error-on-warnings packages/durable-streams
pnpm exec attw --pack packages/durable-streams --profile esm-only
pnpm exec node scripts/check-dist-types.mjs packages/durable-streams
```

The normal test command runs 96 unit/property cases without Neon credentials. `test:package` builds and installs tarballs of this package and the workspace Realtime sibling in an independent temporary consumer. It checks all six public entrypoints, declarations, SQL assets, and licensing. Builds use the shared TypeScript config and tsdown; the unbundled output preserves internal module paths required by process-loss fixtures and SQL asset loading. Do not overlap builds, packaging, or Function bundling that share `dist/`.

Normal CI runs the unit/property cases with coverage. Distribution CI builds the package and its workspace dependencies, checks export resolution with `attw`, runs `test:package`, and compiles declarations with `skipLibCheck: false`. The real-Neon integration command is named `test:integration:neon` because the shared CI automatically invokes every package's `test:integration` without cloud credentials. Full live qualification includes that integration project through `test:e2e`.

Automatic unit, distribution, and actual-Neon test selection requires changes under `packages/durable-streams/`. Shared configs, workspace dependencies, the test harness, and workflow-only edits do not automatically select these tests. Manual dispatch of the live workflow remains available. This is an explicit scope choice for this package; other packages retain their existing selection rules.

The pinned upstream `@durable-streams/server-conformance-tests@0.3.7` imports Vitest 4 at runtime. This package, its coverage provider, and Vite 8 use the named `durable-streams` catalog so that the upstream cases share one runner. Vite 8 uses the WASI compiler in Functions, where spawning a bundled esbuild executable is rejected. Other workspace packages keep the default catalog. Biome's scoped non-null-assertion exception preserves checked SQL/codec array boundaries; other workspace lint rules apply.

Root pnpm overrides constrain the S3 SDK and selected test-tool dependencies to compatible release sets: the CI mirror rejected newer transitive releases with HTTP 403. Independent packed consumers inherit these overrides. Update them together with the lockfile and verify both mirror installation and actual-Neon qualification; do not switch registries to bypass a rejection.

## Full actual-Neon qualification

Postgres, Realtime, and Object Storage fixtures use actual Neon services. Missing credentials fail the gate. Default unit CI never provisions infrastructure. Loopback HTTP/webhook fixtures are protocol adapters, not service substitutes.

Copy [.env.example](.env.example) to an ignored `.env` in this package or at the workspace root. Set `NEON_API_KEY` and `NEON_ORG_ID` for a **dedicated throwaway organization**, using an org-scoped key. The shared e2e harness loads credentials with real environment variables taking precedence. `NEON_API_BASE_URL` optionally selects another control-plane endpoint. The organization must support Functions, Realtime, Object Storage, branch creation, and point-in-time restore.

```sh
pnpm --filter @neon/durable-streams test:e2e
```

The coordinator builds workspace dependencies, creates a uniquely named Postgres 18 `neon-ts-e2e-*` project, and records its ownership before provisioning disposable branches. It then runs:

- Deployed consumer ingress, SSE, cron, and HTTPS webhook checks (9 cases).
- The complete colocated Neon data profile (115 cases; packed rolling tests run separately).
- Transaction/process-loss integration (21 cases).
- All 338 pinned upstream conformance cases with subscriptions and collection enabled.
- Independent packed multi-instance consumers (8 cases).
- Point-in-time branch adoption and in-place restore (2 cases).
- A separate fresh branch with hints enabled and cron absent (2 cases).

The colocated runner ships the unchanged fixtures and a frozen workspace dependency snapshot to a temporary authenticated Node.js 24 Neon Function near the database. It verifies test-file coverage, every result, zero skips, hashes, and cleanup; management credentials stay outside that Function. See [the execution contract](docs/conformance.md). Cross-region local execution remains useful for debugging, but is not a replacement for the full colocated gate.

Alternatively, set `NEON_PROJECT_ID` to an existing **dedicated test project**, and optionally `NEON_PARENT_BRANCH_ID` to its non-expiring parent. The coordinator creates and tests only disposable children; it does not migrate the parent or delete that project. Use fresh state: development schemas and offsets do not need compatibility with abandoned experiments.

The path-filtered [.github/workflows/e2e-durable-streams.yml](../../.github/workflows/e2e-durable-streams.yml) uses the repository's protected runner, prepare action, `NEON_TEST_API_KEY` secret, and `NEON_TEST_ORG_ID` variable. Fork/Dependabot PRs cannot receive those secrets and skip live tests. A maintainer must run the workflow on a trusted repository branch to qualify the CI credential wiring; local evidence does not demonstrate that wiring.

## Focused runs and cleanup

For iterative work, run from this package after building the workspace dependencies:

```sh
# Read credentials from .env.neon.local, which must name a dedicated test project.
node --env-file=.env.neon.local scripts/neon-test-environment.mjs create
node --env-file=.env.neon.local --env-file=.env.neon.test scripts/neon-test-function.mjs
node --env-file=.env.neon.local --env-file=.env.neon.test --env-file=.env.neon.function \
  node_modules/vitest/vitest.mjs run --config vitest.neon.config.ts --project function
NEON_QUALIFICATION_PROFILE=neon node --env-file=.env.neon.local --env-file=.env.neon.test \
  scripts/neon-test-conformance.mjs
# Omit NEON_QUALIFICATION_PROFILE for all 338 upstream cases; use integration for transactions.
node --env-file=.env.neon.local --env-file=.env.neon.test scripts/neon-test-environment.mjs delete
```

The full coordinator uses `try/finally` cleanup. Its 50-minute deadline and the workflow's 55-minute limit keep CI-created projects below the shared harness's one-hour orphan-sweep age. Never overwrite a `.neon-test-state*.json` ledger to unblock a run. After interruption, inspect the recorded ownership and remove only its resources. Rolling and in-place recovery have matching cleanup scripts; delete recovery children before their recorded parent. Branches expire after 24 hours where Neon allows it. The shared harness's later orphan sweep covers abandoned `neon-ts-e2e-*` projects older than one hour; it does not clean an existing dedicated project. `scripts/neon-test-janitor.mjs` is an explicit operator tool for old owned test branches in that project, not a background job.

`NEON_TEST_STATE_FILE`, `NEON_TEST_ENV_FILE`, and `NEON_TEST_FUNCTION_ENV_FILE` allow independent environments. Generated credentials and ledgers stay ignored. Raw output belongs in ignored `qualification-results/`. Commit only sanitized evidence with source/snapshot/lock identities, scope, counts, failures, and cleanup. A subset, retry, older revision, or skipped workflow is not a passing full qualification.

## Development tools

Keep these tools tied to their current callers:

| Tools | Purpose |
| --- | --- |
| `test-package.mjs`, `workspace-artifacts.mjs` | Independent consumer installation and frozen workspace snapshots |
| `neon-test-environment.mjs`, `neon-test-function.mjs`, `neon-test-webhook.mjs` | Owned branch provisioning and real Function/HTTPS fixtures |
| `neon-conformance-artifact.mjs`, `neon-test-conformance.mjs` | Colocated full protocol, data, and process-loss profiles |
| `neon-test-rolling-artifacts.mjs`, `neon-test-rolling-cleanup.mjs` | Packed multi-instance test inputs and cleanup |
| `neon-test-inplace-cleanup.mjs`, `neon-test-janitor.mjs` | Recorded restore cleanup and explicit stale-branch recovery |
| `qualify-load.mjs` | Closed-loop appends, live SSE delivery, digest validation, and backlog/memory samples |
| `neon-test-replay.mjs`, `qualify-replay.mjs` | Deployed replay matrix: ranges/cache, conditionals, forks, slow reads, cancellation, and concurrent writers |

The last two benchmark tools are manual development checks, excluded from CI. Use a recorded disposable environment and build first. For live load, deploy the ordinary consumer with hints enabled, then run from this package:

```sh
DS_LOAD_SECONDS=60 node --env-file=.env.neon.local --env-file=.env.neon.test \
  --env-file=.env.neon.function scripts/qualify-load.mjs
```

`DS_LOAD_WRITERS`, `DS_LOAD_LIVE_READERS`, `DS_LOAD_STREAMS`, and `DS_LOAD_PAYLOAD_BYTES` select the workload. Keep the initial values small, retain the generated `qualification-results/` report, and delete the environment after the run. Results describe that closed-loop workload, not a capacity limit or fleet-wide memory measurement.

Replay uses a separate instrumented Function and requires committed source for provenance. Starting from a fresh recorded environment avoids overwriting another run's ledger or credentials:

```sh
export NEON_TEST_STATE_FILE=.neon-test-state-replay.json
export NEON_TEST_ENV_FILE=.env.neon.replay
export NEON_TEST_FUNCTION_ENV_FILE=.env.neon.replay.function
node --env-file=.env.neon.local scripts/neon-test-environment.mjs create
node --env-file=.env.neon.local --env-file=.env.neon.replay scripts/neon-test-replay.mjs
node --env-file=.env.neon.local --env-file=.env.neon.replay \
  --env-file=.env.neon.replay.function scripts/qualify-replay.mjs
node --env-file=.env.neon.local --env-file=.env.neon.replay scripts/neon-test-environment.mjs delete
```

`REPLAY_CHUNK_BYTES`, `REPLAY_CHUNK_FRAMES`, `REPLAY_BLOCK_BYTES`, `REPLAY_CACHE_BYTES`, and `REPLAY_READ_AHEAD` configure the deployment; `REPLAY_REPETITIONS` configures the client. Clean up after failure as well as success. Benchmarks create only their randomized stream prefixes. Instrumentation belongs in test fixtures and is excluded from the library's public API.

## Contracts

The [documentation index](docs/README.md) links the current architecture, storage, live-delivery, and operations contracts. [Qualification evidence](docs/qualification/README.md) records tested snapshots and limits. Keep development schema changes in the relevant logical baseline; never rewrite an installed migration receipt. Keep Apache-2.0 and Databricks, Inc. copyright. pnpm includes the shared workspace `LICENSE` when packing; `NOTICE` retains package-specific copyright and protocol attribution.
