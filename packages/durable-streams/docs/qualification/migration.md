# Monorepo migration qualification

The implementation is imported from `samwillis/neon-durable-streams` at `b65d6e9` into `packages/durable-streams`, renamed to `@neon/durable-streams`, and adapted to the workspace build, dependency, formatting, packaging, and test conventions. Its Apache-2.0 license and Databricks copyright remain. The package is private/unpublished.

## Scope

The workspace Realtime sibling replaces the standalone published dependency. Tests therefore use that sibling's built code, including in independently installed tarballs and the hosted qualification snapshot. No source-repository Git history, credentials, raw reports, early experiments, or internal sharing draft is imported. The source checkout and its uncommitted edits remain intact; the storage contract's reader-offset clarification is included here.

The root lock retains the existing packages' resolutions; a named catalog scopes Vitest 4, its matching coverage provider, and Vite 8 to this package. The upstream conformance package remains pinned to `0.3.7`. Hosted execution uses the locked WASI compiler because Functions rejects spawning the bundled esbuild executable. Test assertions, property samples, and delivery deadlines are preserved.

## Validation

The complete direct coordinator passed on 2026-11-30 in 779.38 seconds, including cleanup. [Summary and final baseline hashes](migration-summary.json). The final baseline receipt recheck and independent package validation also passed after the small finishing changes described below.

| Check | Result |
| --- | --- |
| Frozen workspace installation | Passed |
| Build and source/test typechecks | Passed |
| Biome, with warnings treated as errors | Passed |
| Unit/property tests on Node.js 22 and 24 | 96/96 on each; coverage produced on 24 |
| Independent tarball consumer | Passed: exports, declarations, SQL, license, and Realtime peer resolution |
| `attw` ESM profile and strict declaration consumer | Passed for all six entrypoints |
| Node.js 20.19 runtime smoke | Passed: public imports, authenticated denial path, migration assets |
| Deployed Function ingress/cron/HTTPS webhook | 9/9; [readiness and bundle identities](migration-summary.json) |
| Full colocated Neon data profile | [115/115, no skips](migration-neon.json) |
| Colocated transaction/process-loss integration | [21/21, no skips](migration-integration.json) |
| Full pinned upstream conformance | [338/338, no skips](migration-conformance.json) |
| Packed multi-instance consumers | [8/8, cleanup complete](migration-packed.json) |
| Point-in-time branch and in-place recovery | 2/2; [in-place restore evidence](migration-inplace.json) |
| Hints-only branch without cron | 2/2, fresh branch with hints enabled and cron absent |
| Final baseline checksum/initialization regression | 4/4 on another fresh actual-Neon branch; cleanup complete |

## Failed preparation attempts

The first four runs stopped before the Neon data cases: a compiler assumption inherited from the standalone build did not match the initially resolved workspace Vite version; including unused optional compiler peers exceeded the Function source-image limit; a required optional Vite peer link was absent; and Vite 6 tried to spawn esbuild on the Function code mount, which returned EACCES. Each allocated branch was deleted.

The [fifth attempt](migration-failed-archive.json) reached every Neon data fixture: 96/115 cases passed, 19 failed, with no skips. The hosted dependency archive omitted the optional `ws` peer link beside the workspace Realtime package. Suite cleanup hooks also reported the same missing dependency. The deployed consumer's 9 checks passed. This was an archive-resolution defect; that run does not establish a Neon Realtime service failure. The next archive includes the required `vite` and `ws` peers while omitting unused optional environments/compilers. Failed output remains in ignored `qualification-results/`; the passing recheck does not erase it.

## Limits

These are direct checks against a recorded disposable child of an existing dedicated Neon test project. Project creation for CI uses the shared harness with Postgres 18 explicitly requested. The secret-bearing GitHub workflow itself has not run, and fork PRs cannot receive its secrets. Commits use `[skip ci]` as requested; a skipped workflow supplies no qualification evidence.

A subsequent CI wiring review renamed the standalone cloud integration command to `test:integration:neon`, keeping it out of shared CI's automatic credential-free `test:integration` step, and added the independent tarball check to distribution CI. The full live coordinator still runs the same integration project. These wiring changes do not alter the recorded runtime tests.

At the author's request, automatic unit, distribution, and live qualification now select Durable Streams only when `packages/durable-streams/` changes. Shared-config, sibling-package, harness, and workflow-only edits do not select its tests; the live workflow retains explicit manual dispatch.

The selection action passed nine temporary Git-fixture scenarios covering package, sibling, shared-config, workflow-only, rename-out, PR, ordinary-push, and initial-push changes. The exact normal-CI unit/coverage command passed 96 cases on Node.js 22; the generic integration step correctly skipped the cloud-only command. Dependency builds, the tarball consumer, `attw`, and strict declaration compilation passed on Node.js 22. GitHub metadata confirmed the existing upstream `NEON_TEST_API_KEY` secret and `NEON_TEST_ORG_ID` variable; the live workflow reuses these, as do Auth, AI Gateway, and shared live e2e suites. No secret values were retrieved or added.

The evidence identifies working-tree snapshots, bundle/archive hashes, dependency locks, actual runtime, settings, counts, and cleanup. A dirty source flag records the pre-commit migration; it is not a claim of testing a clean commit. The final contributor guidance, outer CI timeout, and explicit Postgres 18 coordinator option were completed around those measurements. These do not change library runtime behavior or test assertions. After the full run, one trailing blank line was removed from `0003_storage.sql`; because this changes its checksum, all four baseline migration/receipt cases were rerun on a fresh actual-Neon branch. The final tarball, WebSocket peer resolution, build/typechecks, `attw`, and declaration consumer also passed. The report retains both measured and final SQL identities rather than claiming a clean-commit run.

This migration does not requalify sustained capacity, memory at fleet scale, larger recovery sets, or provider historical object recovery. Original performance/recovery reports remain source-scoped historical evidence in the standalone repository. Run the documented gates again after changes to runtime dependencies, schema, storage, live delivery, or deployment behavior.
