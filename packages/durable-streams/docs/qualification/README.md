# Qualification evidence

These reports record the initial `@neon/durable-streams` monorepo qualification on 2026-11-30. Source import: `samwillis/neon-durable-streams` at `b65d6e9`. JSON evidence retains its original hashes, scope, failures, and cleanup. Later changes are not retroactively qualified by these results.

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

Current CI commands and path selection are documented in [CONTRIBUTING.md](../../CONTRIBUTING.md). The CI selector was checked with nine temporary Git-fixture scenarios; Node.js 22 unit/coverage, dependency builds, tarball installation, export resolution, and declaration compilation also passed.

The evidence identifies working-tree snapshots, bundle/archive hashes, dependency locks, actual runtime, settings, counts, and cleanup. A dirty source flag records the pre-commit migration; it is not a claim of testing a clean commit. The final contributor guidance, outer CI timeout, and explicit Postgres 18 coordinator option were completed around those measurements. These do not change library runtime behavior or test assertions. After the full run, one trailing blank line was removed from `0003_storage.sql`; because this changes its checksum, all four baseline migration/receipt cases were rerun on a fresh actual-Neon branch. The final tarball, WebSocket peer resolution, build/typechecks, `attw`, and declaration consumer also passed. The report retains both measured and final SQL identities rather than claiming a clean-commit run.

This migration does not requalify sustained capacity, memory at fleet scale, larger recovery sets, or provider historical object recovery. Original performance/recovery reports remain source-scoped historical evidence in the standalone repository. Run the documented gates again after changes to runtime dependencies, schema, storage, live delivery, or deployment behavior.
