# Contributing

Thanks for contributing to Neon's JavaScript/TypeScript packages!

## Node.js versions — the two floors

This repo has **two distinct Node.js requirements**, and they are intentionally different:

| Audience | Node.js | Why |
| --- | --- | --- |
| **Contributors** (developing in this repo) | **>= 22** | The toolchain needs it: `pnpm` (10.x) requires Node **22.13+** (it uses `node:sqlite`), and regenerating the `@neon/sdk` types with `@hey-api/openapi-ts` requires Node **22.18+**. |
| **End users** (installing a published package) | **>= 20.19** | Every published package declares `engines.node: ">=20.19.0"`. That is the true floor of the runtime dependency trees (driven by `chokidar@5` / `yargs@18`); nothing published needs Node 22. |

In short: **you build and test on Node 22+, but everything we ship runs on Node 20.19+.** The
repo root `package.json` declares `engines.node: ">=22"` for exactly this reason — it describes
the *contributor* environment, not the published packages.

> Node 20 reached end-of-life on 2026-04-30. We continue to support it as a grace window for
> users who haven't upgraded yet; expect the floor to move to Node 22 once Node 20 usage is
> negligible.

### Using nvm

```bash
nvm install 22 && nvm use 22   # contributor toolchain
```

To sanity-check that a build still runs on the published floor, you can run the built artifacts
(not `pnpm`, which needs 22.13+) under Node 20.19+:

```bash
nvm install 20 && nvm exec 20 node packages/cli/dist/cli.js --version
```

## Development

```bash
pnpm install          # install all workspaces
pnpm build            # build every package (tsc + tsdown)
pnpm test:ci          # run the test suites (Vitest)
pnpm lint:ci          # lint + format check (Biome)
pnpm test:e2e:live    # e2e suites against a real Neon org — needs credentials, see below
```

Scope a command to a single package with a filter:

```bash
pnpm --filter @neon/env build
pnpm --filter @neon/env test:ci
```

## What is where

| Directory | Holds |
| --- | --- |
| `packages/` | Everything published to npm, one directory per package |
| `python/` | Packages published to PyPI. Each is a uv project with its own CI workflow, outside the pnpm workspace and Changesets. They're released through the same external release repository as the npm packages; each package's `RELEASING.md` has the steps |
| `internals/` | `@neon-internals/*` — private, never published, bundled into the packages that use them. Currently the credential and env-resolution code shared by the `neon` CLI and `@neon/env`, and the runtime behind `neon dev`; each has its own README |
| `tests/` | Test-only workspace packages, currently the live e2e harness |

Examples meant for users belong in [`neondatabase/examples`](https://github.com/neondatabase/examples), not in this repository.

See [`AGENTS.md`](./AGENTS.md) for the deeper architecture and per-package notes (especially the
CLI package, which keeps its own toolchain).

Some packages add their own contributing notes for rules that only apply there. Read the
package's file before changing it:

| Package | Notes |
| --- | --- |
| [`@neon/durable-streams`](./packages/durable-streams/CONTRIBUTING.md) | Storage/lifecycle invariants, independent packaging, and full actual-Neon protocol qualification |
| [`@neon/env`](./packages/env/CONTRIBUTING.md) | Why the credential-reuse half lives in `internals/env-core` rather than on the published surface, and the branch-credential rules |
| [`neon` CLI](./packages/cli/CONTRIBUTING.md) | Human `-o table` output: no boxes, TTY-aware columns |
| [`@neon/tools`](./packages/tools/CONTRIBUTING.md) | Tool and input descriptions: generated from the spec, overridden where the spec falls short, enforced by tests |

## Which layer a change belongs in

The `neon` CLI and the Neon MCP server ([`mcp-server-neon`](https://github.com/neondatabase/mcp-server-neon)) share the packages here. Both use `@neon/sdk`. The MCP server, Mastra, and Eve adapters also use `@neon/tools`, which builds agent tool descriptors on the SDK.

Put a change in the lowest layer where every consumer that needs it gets it:

| Layer | Belongs there |
| --- | --- |
| `@neon/sdk` ergonomic layer | API behavior every caller wants: error mapping and messages, retries, readiness waits, pagination, workflows |
| `@neon/tools` | What an agent sees: tool names, descriptions, argument schemas, result shapes |
| `neon` CLI, `mcp-server-neon` | Only what is specific to that consumer: transport, auth, hosting, output rendering |

Decide the layer before writing the change, and name it in the PR with the reason. A fix made in the CLI or the MCP server that every SDK caller would want is in the wrong place. The reverse holds too: don't add a shared abstraction for a consumer that doesn't exist yet.

## CLI for agents

`--help` lists every value an enum flag accepts. If `-y` cannot decide, the error names the flag (and values) to pass. Every command exposes flags for every interactive question so it can run with no TTY (`--agent`, `--project-id`, `--skill`, `--global`, `--oauth`, `--project`, `--template`, …). Coding-agent targeting is `--agent <name>` on `skills`, `plugins`, `mcp`, `init`, and `bootstrap`; detection on `-y`; or omit `-y` in a terminal to pick. `init` and `bootstrap` pass `--agent` to plugins, or to skills and mcp, not both. `link` has no `--agent`. Details: [`AGENTS.md`](./AGENTS.md) (CLI package) and [`packages/cli/AGENTS.md`](./packages/cli/AGENTS.md). Table output: [`packages/cli/CONTRIBUTING.md`](./packages/cli/CONTRIBUTING.md).

## Which CLI commands read `neon.ts`

Only the [dev workflow commands](./AGENTS.md#which-commands-read-neonts) load or edit `neon.ts`. The API client commands work like the REST API: they act on the resource their arguments name, take the default org, project, and branch from `.neon`, and never evaluate `neon.ts`.

```bash
neon functions deploy api --src ./api   # deploys from its flags
neon deploy                             # applies all of neon.ts, including every function it declares
```

## Staging-only features

A CLI feature whose API is only on Neon's staging console ships **staging-only**: the CLI exposes it only when the host requests go to (`--api-host`, else the selected named profile's recorded host, else `NEON_API_HOST`) has the staging hostname `console-stage.neon.build`. Everywhere else it is hidden from `--help` and fails with a "coming soon" error. No feature is gated today; Neon Realtime was until its API reached production. To try one, store a staging API key in a named profile that records the staging host, then select that profile:

```bash
echo "$STAGING_KEY" | neon profile create staging --api-key - --api-host https://console-stage.neon.build/api/v2
neon --profile staging <command> --help
```

The profile keeps `--api-host` and `--oauth-host` (for `neon login --profile staging`) until you pass them again; passing the production URL removes them. `NEON_API_HOST` with `NEON_API_KEY` also works.

- **An endpoint that answers HTTP 500 in production but works on staging is most likely staging-only for now** and needs the gate. Production answered the unreleased Realtime route with 500, not 404.
- **Confirm with the feature's owner that it should be staging-only** before adding or removing a gate.
- The helpers are in `packages/cli/src/utils/staging.ts`. When a staging-only feature ships to production, remove its call sites and any library opt-in it added (or make that opt-in default on), but keep the generic helpers (`isStagingApiHost()`, `stagingFeaturesEnabled()`, `stagingFeaturesEnabledForArgv()`, `StagingOnlyError`, `NEON_STAGING_API_HOST`) and the `stagingOnly` manifest field, so the next one reuses them.

Details, including which helper fits which case: [`AGENTS.md`](./AGENTS.md#staging-only-features).

## Changing hidden or unreleased features

A feature nobody could have found has no users to migrate. That covers a flag or command with `hidden: true`, a staging-only feature, and anything not in a published release yet. Rename, reshape, or remove it in place, with no deprecation alias, no error that names the old spelling, no hidden placeholder option that catches it, and no changeset line about the old form. Reviewers don't ask for one either.

A migration path is for something a user could have found: listed in a published release's `--help` against production, documented in a README or the docs, or exported from a published package. A changelog line about a hidden flag doesn't make it documented.

## Testing

The standard suite uses [Vitest](https://vitest.dev/) and does not call live Neon services:

```bash
pnpm test:ci                          # every package
pnpm --filter @neon/config test:ci   # one package
```

Workspace packages import each other through their build output (`dist`), not their source, so a
package's tests can see a dependency's last build instead of the source you just edited. Some
packages build their workspace dependencies in `test`; check the package script rather than
assuming it does. The reliable sequence is:

```bash
pnpm --filter @neon/config... build
pnpm --filter @neon/config test:ci
```

`neonctl` is the important exception: its tests import `neon/dist/cli.js`, but its `test` script
does not build `neon`. Build `neon` first when running that suite locally. CI handles this
explicitly: shard 4 runs `neon test:ci`, which builds the CLI, before it runs `neonctl test:ci`.

### Pull request CI

The `CI` workflow splits the standard suite into five parallel jobs:

- four Vitest file shards for `neon`, the CLI package
- one job for every non-CLI package except `neonctl`

`neonctl` runs after CLI shard 4 because its compatibility shim imports the built `neon` CLI.
The four shards together select every CLI test file exactly once:

```bash
pnpm --filter neon test:ci \
  --coverage --coverage.reporter=json --shard=1/4

pnpm --recursive \
  --filter='./packages/**' --filter='!neon' --filter='!neonctl' \
  test:ci --coverage --coverage.reporter=json
```

Replace `1/4` with `2/4`, `3/4`, or `4/4` to reproduce another shard. Vitest shards test
**files**, not individual tests. A large generated matrix inside one file remains on one
runner; splitting that file is the way to distribute it further.

The test runners belong to the protected runner group. They can install packages from the
Databricks mirror but cannot reach Codecov's public verification endpoints. Each job therefore
emits Istanbul JSON coverage, uploads the package-named reports as a GitHub artifact, and stops
there. A dependent `Coverage` job on `ubuntu-latest` downloads all five artifacts and performs
one OIDC-authenticated Codecov upload. Coverage upload errors fail that job.

## Live Neon e2e tests

`pnpm test:e2e:live` runs the `@neon/sdk`, `@neon/config`, `@neon/config-runtime`, `@neon/env`,
`@neon/effect`, and `neon` (the CLI) e2e suites against the real Neon API, creating and deleting real projects. The
CLI suite spawns the built binary and parses its JSON output. All of them are excluded
from `pnpm test:ci`, so you only pay for them when you ask for them.

### Setup

You need a Neon organization you are willing to lose. **The suites delete every project named
`neon-ts-e2e-*` that the key can see**, so never point them at an org holding anything you care
about, and never at a personal or production one. The org must be on the **Launch plan or
above** — one test protects a branch, which the free plan disallows.

1. Create a throwaway organization in the [Neon console](https://console.neon.tech).
2. Create an **organization-scoped** API key in that org's settings. Org-scoped matters: the key
   physically cannot see anything outside that org, so the cleanup sweep can't reach your other
   projects. A user-scoped key works too, but then `NEON_ORG_ID` is effectively required.
3. Copy any package's `.env.example` to a `.env` **at the repository root** and fill it in. Every
   suite reads the root file, so you configure this once:

   ```bash
   cp packages/sdk/.env.example .env
   ```

   ```bash
   NEON_API_KEY=napi_...                    # the org-scoped key from step 2
   NEON_ORG_ID=org-...                      # the throwaway org
   ```

4. Run them:

   ```bash
   pnpm test:e2e:live                       # every suite
   pnpm --filter @neon/sdk test:e2e         # just one
   ```

### Environment variables

| Variable | Required | Meaning |
| --- | --- | --- |
| `NEON_API_KEY` | yes | Org-scoped key for the throwaway org |
| `NEON_ORG_ID` | recommended | Pins project creation, listing and cleanup to one org. Required in practice for a user-scoped key |
| `NEON_PROJECT_ID` | only for project-scoped keys | Targets a fixed project; tests that need to create one skip themselves |
| `NEON_API_BASE_URL` | no | Point at a non-production API. Defaults to `https://console.neon.tech/api/v2` |

Values resolve highest-priority-first: a real environment variable, then the package's own
`.env`, then the repository-root `.env`. So exporting a variable in your shell overrides the
file, and a package-local `.env` overrides the root one when you need a single suite to differ.

`.env` files are gitignored (`.env.example` is the tracked exception). Don't commit one.

Adding a **new** variable? Read it through `tests/e2e-harness`, add it to every package's
`.env.example` and to the table above, and — for CI — see the "How CI supplies them" steps in
[`AGENTS.md`](./AGENTS.md), which cover the repository secret or variable and the workflow
mapping.

### The AI Gateway suite

`pnpm --filter @neon/ai-sdk-provider test:e2e` is a separate live suite and is **not** part of
`test:e2e:live`, because a run calls well over a hundred live models — it exercises every model
the branch serves on two major AI SDK versions.

It takes the same `NEON_API_KEY` and provisions its own gateway: a throwaway project, then a
branch credential scoped to `ai_gateway:invoke`, both removed when the run ends. The gateway
exists on every branch and needs no setup, but **model access is granted per account**, so the
account behind the key needs every id in `packages/ai-sdk-provider/e2e/helpers.ts`. To run
against a branch you already have instead, set `NEON_AI_GATEWAY_BASE_URL` and
`NEON_AI_GATEWAY_TOKEN` (both, or neither) from `neon env pull`.

### The Neon Auth suite

`pnpm --filter @neon/auth test:e2e` is a separate live suite, **not** part of
`test:e2e:live`, for the same budget reason as the gateway suite: it provisions a real
project and signs real users up, which belongs on changes that can affect it rather than on
every pull request.

It takes the same `NEON_API_KEY` and provisions everything itself: a throwaway project,
Neon Auth enabled on its default branch with email verification off — the only way a
headless signup can succeed — and both removed when the run ends. The suite is small on
purpose (see `packages/auth/e2e/`): a headless run covers the endpoint table the
server-side proxy depends on and the password session and JWT handshake; everything that
needs a browser or an outside party — OAuth, magic link, OTP delivery — is out of scope.

### Durable Streams

`pnpm --filter @neon/durable-streams test:ci` runs offline unit/property tests.
Its [package development guide](packages/durable-streams/CONTRIBUTING.md) covers
the independent `test:e2e` qualification: actual Neon Postgres, Realtime, Object
Storage, deployed Functions, the complete upstream protocol suite, and recovery.
It uses the shared harness credential contract (`NEON_API_KEY`, `NEON_ORG_ID`,
optional `NEON_PROJECT_ID` and `NEON_API_BASE_URL`) in a dedicated throwaway org.
`.github/workflows/e2e-durable-streams.yml` maps the existing
`NEON_TEST_API_KEY` secret and `NEON_TEST_ORG_ID` variable; secret-bearing jobs
skip fork and Dependabot PRs. See the package README for current release availability.

### In CI

These run as the `e2e (live Neon)` workflow on every pull request from this repository, using a
maintained throwaway org. The gateway suite runs as `e2e (live AI Gateway)` and the auth suite
as `e2e (live Neon Auth)`, both path-filtered to their package and `tests/e2e-harness/` so
their spend tracks the code they cover. All three workflows map the repository secret
`NEON_TEST_API_KEY` onto `NEON_API_KEY` and the repository variable `NEON_TEST_ORG_ID` onto
`NEON_ORG_ID`, so the contract is identical to your local one.

Fork and Dependabot PRs skip the job, because GitHub does not expose repository secrets to
untrusted pull request code. **You do not need credentials to contribute** — open the PR and a
maintainer will run the suite before merging.

The shared plumbing lives in `tests/e2e-harness`, a private workspace package that is never
published; see its README for the cleanup rules it enforces.

## Changing the supported Node floor

If you bump a dependency that raises the runtime floor, update **every published package's**
`engines.node` accordingly, refresh the `> **Requirements:**` note in each package `README.md`,
and update the table above. Don't lower a package's `engines` below what its dependency tree
actually supports.

## Changesets

User-facing changes need a changeset:

```bash
pnpm changeset        # pick package(s) + bump + summary
```

Commit the generated `.changeset/*.md` with your PR. See the "Release Management" section of
[`AGENTS.md`](./AGENTS.md) for how releases are cut and published.

A CLI release publishes two packages, always `neon` first and `neonctl` second. `neonctl` wraps
`neon` and pins its exact version, so it cannot install until that `neon` is on npm. See
"Publish order" in [`AGENTS.md`](./AGENTS.md).
