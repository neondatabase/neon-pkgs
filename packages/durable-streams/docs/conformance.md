# Full conformance on Neon

`pnpm test:conformance:neon` deploys the actual Vitest coordinator beside the test branch's Postgres, Realtime, and Object Storage. It runs the existing `test/conformance/server.test.ts`, including its loopback HTTP adapter and upstream loopback webhook fixtures. Required consumer ingress and public HTTPS webhook tests remain separate: the adapter is a fixture inside the coordinator, not the production Function ingress.

The upstream package remains pinned to `@durable-streams/server-conformance-tests@0.3.7`. This command applies no name filters, exclusions, retries, clock substitutions, sample reductions, or upstream edits. Success requires a zero exit code, a successful report, exactly 338 total/passed cases, zero failures, zero pending/todo cases, and completed resource cleanup. Subscriptions stay enabled.

## Packaging and execution

The builder snapshots an explicit list of source, fixture, migration, configuration, and lock files into a temporary directory. Its frozen dependency installation cannot see cloud/database credentials and does not run install scripts. It packages the required dependency graph, including the locked WASI compiler selected by this package's scoped Vite 8 dependency. Library runtime dependencies and upstream test code are unchanged.

Observed Function constraints require two parts:

- A private, hash-pinned suite archive on the disposable branch's Object Storage. The launcher verifies the exact size and SHA-256 before unpacking it.
- The small authenticated launcher and executable/native dependencies in the deployed ZIP. Functions rejected ZIP uploads over 32 MiB and rejected the large native Rolldown addon during source-image creation. The scoped Vite 8 compiler uses Rolldown WASI and avoids spawning an esbuild executable. The writable `/tmp` mount rejects executable mappings. Required native addons are deployed on the code mount and linked into the extracted graph instead; tests do not depend on spawning user-supplied executables.

The launcher targets Linux ARM64 with glibc and rejects another architecture. Each report records the actual Function Node version, architecture/libc, compiler variant, source commit/dirty state, source snapshot, fixture, upstream entrypoint, dependency lock, suite archive, native file hashes, launcher, and deployment ZIP. These identify the tested inputs; a matching package version alone does not.

The runtime receives only the isolated data-service credentials and a random per-deployment caller key. It receives no Neon management credential and accepts no source code, commands, test patterns, or environment overrides from requests. Authenticated SSE carries bounded, redacted log lines, heartbeats, and the full sanitized JSON result. Cancellation/shutdown stops the child process group; the coordinator has a finite execution deadline. Temporary files, its exact Function slug, and the exact suite object are removed afterward. Whole-branch cleanup, branch expiry, and the shared harness orphan sweep cover interrupted runs; the explicit project janitor is available for an existing dedicated test project.

## Running

From the workspace root, `pnpm --filter @neon/durable-streams test:e2e` provisions an isolated environment and runs the full data, integration, conformance, consumer, and recovery gates. See [CONTRIBUTING.md](../CONTRIBUTING.md) for credentials, focused commands, and cleanup.

From the package directory, run only colocated conformance on an already recorded disposable environment:

```sh
node --env-file=.env.neon.local --env-file=.env.neon.test scripts/neon-test-conformance.mjs
```

Set `NEON_QUALIFICATION_PROFILE=neon` or `integration` for those complete fixture profiles. The tool rejects default/protected branches and mismatched ledgers. `conformance-results.json` holds the sanitized upstream results; `qualification-results/colocated-*.json` records provenance and gate outcome.

## Results

The [actual-Neon workflow](../../../.github/workflows/e2e-durable-streams.yml) uploads sanitized results as the `durable-streams-qualification` artifact, including failed runs when reports are available. Multi-instance and in-place recovery reports are retained alongside the colocated results. Published per-test reports include names and statuses only; failure messages, stacks, and stdout remain outside public artifacts for all profiles, including conformance. Local reports stay in ignored `qualification-results/`; link the relevant CI run and artifacts from a PR rather than committing generated reports.

Each result applies only to its recorded source, dependency, bundle, runtime, and settings. A subset, skipped workflow, or earlier revision does not qualify a new change. These functional gates do not establish sustained capacity, fleet-wide memory bounds, or provider recovery of deleted historical objects. Manual [benchmarks](../benchmarks/README.md) measure selected workloads separately.
