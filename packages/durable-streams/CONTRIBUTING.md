# Developing @neon/durable-streams

Read the workspace [contributor guide](../../CONTRIBUTING.md) first. This package is an embeddable server library, not a managed Neon service. Its first implementation release is pending; npm `0.0.0` is a placeholder. Runtime consumers need Node.js 20.19+ and `pg` 8; contributors use the workspace's pnpm 10.30.3 and the current Node.js 22 release (22.13+ for the test compiler; 24 for the hosted qualification toolchain).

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

The normal test command runs unit/property cases without Neon credentials. `test:package` builds and installs tarballs of this package and the workspace Realtime sibling in an independent temporary consumer. It checks all six public entrypoints, declarations, SQL assets, and licensing. Builds use the shared TypeScript config and tsdown; the unbundled output preserves internal module paths required by process-loss fixtures and SQL asset loading. Do not overlap builds, packaging, or Function bundling that share `dist/`.

Normal CI runs the unit/property cases with coverage. Distribution CI builds the package and its workspace dependencies, checks export resolution with `attw`, runs `test:package`, and compiles declarations with `skipLibCheck: false`. The real-Neon integration command is named `test:integration:neon` because the shared CI automatically invokes every package's `test:integration` without cloud credentials. Full live qualification includes that integration project through `test:e2e`.

Unit and distribution tests use the workspace's normal changed-package/dependent selection, including shared build/configuration inputs. Live qualification runs for changes in this package, Realtime, the shared e2e harness, its workflow, or the root manifest/lock/catalog. Manual dispatch remains available. The distribution consumer also runs on the minimum supported Node.js 20.19.0 runtime.

The pinned upstream `@durable-streams/server-conformance-tests@0.3.7` imports Vitest 4 at runtime. This package, its coverage provider, and Vite 8 use the named `durable-streams` catalog so that the upstream cases share one runner. Vite 8 uses the WASI compiler in Functions, where spawning a bundled esbuild executable is rejected. Other workspace packages keep the default catalog. Biome's scoped non-null-assertion exception preserves checked SQL/codec array boundaries; other workspace lint rules apply.

Root pnpm overrides constrain the S3 SDK and selected test-tool dependencies to compatible release sets: the CI mirror rejected newer transitive releases with HTTP 403. Independent packed consumers inherit these overrides; the results qualify this locked graph, not every version allowed by the published dependency ranges. Review these constraints before publication. Update them together with the lockfile and verify both mirror installation and actual-Neon qualification; do not switch registries to bypass a rejection.

### Use an unreleased build in an application

To try workspace changes before publication, build and pack both the server and its matching Realtime SDK from the workspace root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @neon/durable-streams... build
pnpm --filter @neon/durable-streams pack --out /tmp/neon-durable-streams.tgz
pnpm --filter @neon/realtime pack --out /tmp/neon-realtime.tgz
```

In the consuming application's `package.json`, add this override alongside any existing configuration so the server's transitive Realtime import uses the local SDK build:

```json
{
  "pnpm": { "overrides": { "@neon/realtime": "file:/tmp/neon-realtime.tgz" } }
}
```

Then install the server tarball:

```sh
pnpm add /tmp/neon-durable-streams.tgz pg @neon/functions
```

Use this override only while testing local tarballs. After the matching packages are published, use the normal registry dependency and remove the local override.

## Full actual-Neon qualification

Postgres, Realtime, and Object Storage fixtures use actual Neon services. Missing credentials fail the gate. Default unit CI never provisions infrastructure. Loopback HTTP/webhook fixtures are protocol adapters, not service substitutes.

Copy [.env.example](.env.example) to an ignored `.env` in this package or at the workspace root. Set `NEON_API_KEY` and `NEON_ORG_ID` for a **dedicated throwaway organization**, using an org-scoped key. The shared e2e harness loads credentials with real environment variables taking precedence. `NEON_API_BASE_URL` optionally selects another control-plane endpoint. The organization must support Functions, Realtime, Object Storage, branch creation, and point-in-time restore.

```sh
pnpm --filter @neon/durable-streams test:e2e
```

The coordinator builds workspace dependencies, creates a uniquely named Postgres 18 `neon-ts-e2e-*` project, and records its ownership before provisioning disposable branches. It then runs:

- Deployed consumer ingress, SSE, cron, and HTTPS webhook checks.
- The complete colocated Neon data profile (packed multi-instance tests run separately).
- Transaction/process-loss integration.
- All 338 pinned upstream conformance cases with subscriptions and collection enabled.
- Independent packed multi-instance consumers.
- Point-in-time branch adoption and in-place restore.
- A separate fresh branch with hints enabled and cron absent.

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

The full coordinator uses `try/finally` cleanup. Its 40-minute process-group deadline, 45-minute Actions step limit, and the workflow's 55-minute limit keep CI-created projects below the shared harness's one-hour orphan-sweep age. Never overwrite a `.neon-test-state*.json` ledger to unblock a run. After interruption, inspect the recorded ownership and remove only its resources. Multi-instance and in-place recovery have matching cleanup scripts; delete recovery children before their recorded parent. Branches expire after 24 hours where Neon allows it. A separate always-run CI step deletes only the exact project recorded in the qualification ledger, including a lost create response. The workflow also sweeps old abandoned projects at startup. The shared harness's orphan sweep covers abandoned `neon-ts-e2e-*` projects older than one hour; it does not clean an existing dedicated project. `scripts/neon-test-janitor.mjs` is an explicit operator tool for old owned test branches in that project, not a background job.

`NEON_TEST_STATE_FILE`, `NEON_TEST_ENV_FILE`, and `NEON_TEST_FUNCTION_ENV_FILE` allow independent environments. Generated credentials and ledgers stay ignored. Raw output belongs in ignored `qualification-results/`. Use sanitized CI artifacts and PR links to record source/snapshot/lock identities, scope, counts, failures, and cleanup; keep generated reports out of Git. A subset, retry, older revision, or skipped workflow is not a passing full qualification.

Cleanup emits JSON audit events for a found or absent ledger, preserved nonowned projects, exact owned project names and IDs deleted or already gone, and startup orphan-sweep results. A failed or refused cleanup retains its ledger for retry; free-form API errors and credential fields are excluded from these events.

## Development tools

`scripts/` contains package validation and real-Neon test setup/cleanup:

| Tools | Purpose |
| --- | --- |
| `test-package.mjs`, `workspace-artifacts.mjs` | Independent consumer installation and frozen workspace snapshots |
| `neon-test-environment.mjs`, `neon-test-function.mjs`, `neon-test-webhook.mjs` | Owned branch provisioning and real Function/HTTPS fixtures |
| `neon-conformance-artifact.mjs`, `neon-test-conformance.mjs` | Colocated full protocol, data, and process-loss profiles |
| `neon-test-multi-instance-artifacts.mjs`, `neon-test-multi-instance-cleanup.mjs` | Independently packed multi-instance test inputs and cleanup |
| `neon-test-qualification-cleanup.mjs` | Independent workflow cleanup of the owned test project |
| `neon-test-inplace-cleanup.mjs` | Recorded restore and preserved-branch cleanup |
| `neon-test-janitor.mjs` | Manual cleanup of stale owned branches in an existing dedicated test project |

The [fixture inventory](test/fixtures/README.md) explains the deployed consumers, child processes, and fixed chunk sample used by automated tests. Shared test settings live in `test/helpers/`.

Optional performance tools and their instrumented fixtures live in [benchmarks/](benchmarks/README.md). They measure append/SSE load and replay ranges, caching, slow reads, and cancellation. They are excluded from CI and the published package.

## Contracts

The [documentation index](docs/README.md) links the current architecture, storage, live-delivery, and operations contracts. [Conformance](docs/conformance.md) explains test execution, artifact provenance, and limits. Keep development schema changes in the relevant logical baseline; never rewrite an installed migration receipt. Keep Apache-2.0 and Databricks, Inc. copyright. pnpm includes the shared workspace `LICENSE` when packing; `NOTICE` retains package-specific copyright and protocol attribution.
