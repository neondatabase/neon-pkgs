# Manual benchmarks

These tools measure selected workloads against actual Neon Postgres, Realtime, Object Storage, and Functions. They are excluded from CI and the published package. Passing a benchmark validates that workload's bytes and measurements; it does not establish a capacity limit or fleet-wide memory bound.

Run from this package directory after the workspace build in [CONTRIBUTING.md](../CONTRIBUTING.md). Use `.env.neon.local` for a dedicated test project's management credentials. Each run must use an owned disposable branch; always run its cleanup command after success or failure. Never overwrite another run's environment or ownership files.

## Append and live delivery

`load.mjs` measures append acknowledgements, SSE delivery, rotations, durable replay, maintenance backlog, database connections, and per-instance memory snapshots. It validates delivered bytes against durable replay.

```sh
node --env-file=.env.neon.local scripts/neon-test-environment.mjs create
NEON_TEST_MAINTENANCE_HINTS=on node --env-file=.env.neon.local --env-file=.env.neon.test \
  scripts/neon-test-function.mjs
DS_LOAD_SECONDS=60 node --env-file=.env.neon.local --env-file=.env.neon.test \
  --env-file=.env.neon.function benchmarks/load.mjs
node --env-file=.env.neon.local --env-file=.env.neon.test scripts/neon-test-environment.mjs delete
```

`DS_LOAD_WRITERS`, `DS_LOAD_LIVE_READERS`, `DS_LOAD_STREAMS`, and `DS_LOAD_PAYLOAD_BYTES` select the workload. Start small. The optional `DS_LOAD_REALTIME_PROBE=1` adds direct head-notification measurements, which also change the subscription load. Routed health snapshots describe one Function instance; database connection counts cover the database.

## Replay and HTTP ranges

`deploy-replay.mjs` deploys the instrumented server in `fixtures/replay-function.mjs`. `replay.mjs` validates deterministic binary/JSON data while measuring ranges, caches, forks, conditional requests, slow reads, cancellation, and concurrent writers. The shared inputs are in `fixtures/replay-data.mjs`.

Commit the source before deploying so reports can identify it. Use separate ownership and environment files:

```sh
export NEON_TEST_STATE_FILE=.neon-test-state-replay.json
export NEON_TEST_ENV_FILE=.env.neon.replay
export NEON_TEST_FUNCTION_ENV_FILE=.env.neon.replay.function
node --env-file=.env.neon.local scripts/neon-test-environment.mjs create
node --env-file=.env.neon.local --env-file=.env.neon.replay benchmarks/deploy-replay.mjs
node --env-file=.env.neon.local --env-file=.env.neon.replay \
  --env-file=.env.neon.replay.function benchmarks/replay.mjs
node --env-file=.env.neon.local --env-file=.env.neon.replay scripts/neon-test-environment.mjs delete
```

`REPLAY_CHUNK_BYTES`, `REPLAY_CHUNK_FRAMES`, `REPLAY_BLOCK_BYTES`, `REPLAY_CACHE_BYTES`, and `REPLAY_READ_AHEAD` configure the deployment; `REPLAY_REPETITIONS` configures the client. The clients write reports under ignored `qualification-results/`. Keep run identities, settings, failures, and cleanup with any shared results.
