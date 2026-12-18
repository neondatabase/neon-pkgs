# Realtime schemas

The active public contracts have stable filenames. Keep future revisions in
these files so their changes remain easy to review:

| Contract | Canonical source and package export | Current identity |
| --- | --- | --- |
| WebSocket messages | `realtime-protocol.schema.json` | Protocol v4 |
| Decoded query capabilities, legacy secret | `realtime-query-capability.schema.json` | Capability v2 |
| Decoded query capabilities, HPKE envelope | `realtime-query-capability-v3.schema.json` | Capability v3 |
| Decoded subset grants, legacy secret | `realtime-subset-capability.schema.json` | Subset capability v1 |

The subset contract is separate from parent authorization. Its mandatory
`purpose: "read_subset"` cannot authorize subscribing or renewing a parent.
It binds the original parent SQL and typed parameters, plus an independently
parameterized complete subset `SELECT` over `__parent`. Both parameter lists
start at `$1`. The service must compare the full authorized parent binding;
the public fingerprint alone does not authorize a read. Subset results keep
the parent's full projection and hidden row identities.

Subset capability v1 uses the existing version-2 legacy-secret JWE envelope;
its schema version identifies the new purpose-specific claims contract. It
does not change query capability v2/v3. Public subset reads are introduced
separately in WebSocket protocol v4.

Capability v3 has its own file because v2 stays active: v3 envelopes carry
Postgres credentials sealed to the branch's HPKE public key, and v2 tokens are
signed with the legacy secret. `x-hpkeCompact` records the compact form and the
HPKE suite.

`realtime-envelope-v3.fixtures.json` holds sealed v3 envelopes, valid and
invalid, for the proxy's parser tests. Hadron vendors it the same way as the
schemas. `scripts/generate-envelope-fixtures.mjs` regenerates it
deterministically (`pnpm --filter @neon/realtime generate:fixtures`), using
`@hpke/core` directly rather than the SDK. The build and tests fail when the
committed file is stale. The fixtures hold test keys only and are not
published to npm.

Import them through `@neon/realtime/schema/<filename>`. The version remains in
`$id` and `title`; `$schema` identifies the JSON Schema dialect. Protocol and
capability versions evolve independently. A source filename is not a wire
protocol identifier.

After editing an active schema, run `pnpm --filter @neon/realtime generate` to
refresh the generated TypeScript types and standalone protocol validator.
Build and test scripts check that the generated files match the active schemas.

## Legacy contracts and export compatibility

The schemas under `legacy/` are frozen snapshots. No generator or runtime code
consumes them. The isolated legacy contract test checks their exact bytes and
their original contracts. Shared fixtures belong to the active codec and
contract tests.

Existing versioned package exports retain their original contracts:

- Protocol v1, protocol v2, protocol v3 and capability v1 versioned exports resolve to their
  frozen legacy snapshots. The protocol v2 snapshot keeps the exact bytes the
  v2 export resolved to before protocol v3 became active.
- Protocol v4 and capability v2 versioned exports alias the active schemas.

Keep the legacy export throughout 0.2. Remove its snapshot, export, package-test
entry and isolated legacy tests at the next compatibility-breaking release,
with a changeset announcing the removal. Before changing either active
contract's version, preserve or explicitly remove its old versioned export;
never let an old versioned export silently resolve to a newer contract.

## Proxy synchronization and rollout

The Realtime proxy vendors these schemas from immutable commits and pins them by
digest. Existing pins remain valid at their original commits and source paths.
Protocol v3 was first published as `schema-next/realtime-protocol-v3.schema.json`;
it is now the active `realtime-protocol.schema.json` with its bytes unchanged, so
both paths have the same digest. Protocol v2 keeps its bytes under `legacy/`.

This SDK requests only `neon.realtime.v4`, including on reconnect, and emits
capability v2. Deploy a proxy that serves protocol v4 before releasing it.
Protocols v1–v3 remain available for previously released clients.

Protocol v4 adds `subscribe.mode` (eager by default) and finite
`read_subset` commands scoped to an admitted live ID and epoch.
Each read carries a client-generated subset ID, echoed by its
`subset_start`, indexed `subset_batch` frames and terminal `subset_end` or
`subset_error`. The start's `first_sequence` identifies the exact stream cut:
all following committed changes are newer than the selected snapshot and must
be replayed after its original rows. MVCC evidence is informational and does
not filter that replay. Preserve original SQL row order in subset batches;
do not sort them by row identity.

On-demand admission has no baseline. Parents must be eligible incremental
unordered collections; their changes contain no moves or segment holes. An
epoch reset invalidates loaded subsets without sending a replacement result.
Only one finite read runs per subscription at a time. Aborting a read locally
discards its result; its terminal frame is consumed before the next read is sent.
Aborting does not send a backend cancellation command. Reads reuse the existing
worker lifecycle and PostgreSQL statement timeout, without a subset-specific deadline. Read failures do not fail
the parent subscription.

Protocol v3 adds partial refreshes. A publication can commit a hole
(`segments_pending`): some of a live query's rows for that tick arrive later, in
a round. A round is a baseline sync whose `scope` is `selected`: it replaces
only the named segments and resolves the holes in its `covered` range. Rows and
upserts of multi-row segments carry an opaque `segment_tag`, and rows of an
ordered round can carry `after_row_key`. Applications never see tags, scopes
or holes; the client turns each round into an ordinary `changes` update.

V2 added `move` with required `row_key` and
`after_row_key`; the latter is a row key or null for head. Validate normalized
program structure after joining fragments, then validate row/anchor existence
against the private candidate result.

The live-query API names such as `useLiveQuery` and `SealedLiveQuery`, the `live`
lifecycle state and `live_id` wire field are unchanged. The single-key secret
uses the opaque prefix `nrt_live_1`. The fingerprint domain remains
`neon-live-query-fingerprint-v1\0`.

Protocol v2 requires one bounded `client_info` message after `ready` and before
subscription commands. Capability v2 adds authenticated, bounded issuer
metadata. Query sources and downstream release-line buckets are closed;
unrecognized canonical release lines normalize to `unknown`, so metric
cardinality remains fixed.
