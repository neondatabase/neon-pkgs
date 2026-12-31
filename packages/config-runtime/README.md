# @neon/config-runtime

Imperative runtime for [`@neon/config`](../config): run a `neon.ts` policy against the Neon API — `inspect`, `plan`, `apply` (push/pull) — and bundle + deploy Neon Functions.

> This package pulls in `esbuild`, so import it from your CLI or CI — **not** from a `neon.ts` policy. Keep policies side-effect-free; that's what `@neon/config` is for. New code should import from `@neon/config-runtime/v1` to pin a major.

## Install

```bash
npm install @neon/config-runtime
```

> **Requirements:** Node.js >= 20.19.

## API

- `inspect` / `plan` / `apply` — read the current branch state, diff a policy against it, and apply the changes. `PushResult.customDomains` lists declared hostnames with `slug` and, after apply, `cnameTarget`. Static `customDomains` apply only on the default branch; see [`@neon/config`](../config/README.md#default-branch-only-fields).
- `pullConfig` / `pushConfig` — lower-level pull/push primitives. Pass `search: true` to `pullConfig` or `inspect` to read whether Lakebase Search is installed; it runs SQL in the branch's database, so it is off by default.
- `plan`, `apply`, and `pushConfig` accept `functionCacheDir`. Pass the same private directory and `bundleFunction` (if supplied) to each call. The runtime compares a digest of the local bundle, runtime, and environment patch against the upload for the active deployment. A match with the same display name returns `action: "noop"`. Turning `auth`, `dataApi` or Realtime on or off in the policy uploads every declared function, because Neon injects their variables. A custom `bundleFunction` can return ZIP bytes or a file map (`Record<string, Uint8Array>`). The runtime compresses file maps only on upload.
- `apply` rechecks skipped functions before returning. If a function was deleted, replaced, renamed, or redeployed during the build, `apply` throws `PLATFORM_CONFLICT`. Review a fresh plan before retrying. Earlier changes may already have applied.
- The built-in bundler excludes a nested `functionCacheDir` when packaging Python functions and prebuilt directories (`bundler: "none"`). If your own bundler calls `bundleAsIs`, pass the same directory as `bundleAsIs(fn, { functionCacheDir })`.
- `plan` shows an upload if there's no local record or `experimental.hooks.deploy.before` is set. Run the hook through `beforeMutations` on `apply` to compare the rebuilt files. Python functions, functions with inline bundlers, and functions that stage packages upload on every `apply` so `plan` can skip builds, callbacks, and package installs.
- `plan` compares up to four cached bundles at once and returns changes and warnings in declaration order. If a comparison fails, `plan` reports the cause and keeps the upload in the plan. `apply` runs serially and stops on a bundling error.
- `functions: {}` and `preview: { functions: {} }` check for undeclared functions even without a local cache. A failed listing produces a warning when no functions are declared and stops `plan` or `apply` when at least one is declared.
- `createBranch` — create a branch to target.
- `buildFunctionBundle` — ZIP a function for deploy, honoring `bundler`. Omit / `"esbuild"`: a file `source` is the entry; a directory is searched for `index.ts`, then `index.js`, then `index.mjs`. `"none"`: zip `source` as-is. An inline function: zip the file map it returns. On the esbuild path, `externalPackages` are passed to esbuild's `external`, and unless an entry sets `includeFiles: false` the package's real files are staged into the archive. Reports a bundled-in native dependency that was never declared, as a warning.
- `bundleAsIs` — read a prebuilt directory or `index.mjs` / `index.js` file into a file map without loading esbuild. The packaged CLI uses this for `bundler: "none"` / `--no-bundle` so it never pulls esbuild into its snapshot. `buildFunctionBundle` calls it for `"none"`; call it directly when you need the file map (for example to write files for `neon dev`) rather than a ZIP. Each file's bytes carry its mode, `0755` when the file is executable (on Windows, an ELF binary or a `#!` script) and `0644` otherwise, and `zipFunctionBundle` writes it into the archive. Bytes you replace or copy carry no mode and ship without an executable bit, like an inline bundler's files. Writing the map to disk yourself doesn't apply the modes.
- `resolveEsbuildEntry` — resolve a file or directory `source` to the esbuild entry path.
- `traceNativePackages` — install the packages a function stages for the runtime target (`RUNTIME_TARGET`: linux-arm64, glibc) into a throwaway directory, trace the files they reach, and return them keyed by archive path with the `node_modules` layout preserved. Called by `buildFunctionBundle`; exported for a CLI that supplies its own bundler.
- `findUndeclaredNativePackages` / `describeNativeFinding` — advisory detection of a native package that was bundled in without being declared, and the report text for it. Evidence only: it cannot prove the code path is reached, so it must never fail a deploy.
- `assertZipWithinLimits` — check a finished archive against the build service's size limits (`DEFAULT_ARCHIVE_LIMITS`), with an error naming the largest files.
- `zipFunctionBundle` — check a file map against `DEFAULT_ARCHIVE_LIMITS`, zip it, and check the archive. Use it rather than your own ZIP writer: an archive of 65,535 files or more must be ZIP64, which it writes and fflate's `zipSync` does not, and the limit checks cannot tell.

```ts
import { inspect, plan, apply } from "@neon/config-runtime/v1";
```

See [`@neon/config`](../config) for authoring the `neon.ts` policy these operate on.

`apply` / `pushConfig` treat explicit `dataApi: false` as a Data API delete (override).
Omitting `dataApi` leaves an existing integration alone.
For an existing Data API, `dataApi: { settings: { dbMaxRows: 500 } }` updates the row limit and preserves the other settings reported by the branch when the plan was built.

## Managed Better Auth

When Auth is enabled, `pullConfig` and `inspect` return `auth: true` in `config` by default. Pass `authSettings: true` to read [Managed Better Auth settings](../config/README.md#managed-better-auth). Both omit custom social provider credentials, SMTP credentials, and enabled webhook destinations.

```ts
const { config } = await inspect({ projectId, branchId, apiKey, authSettings: true });
```

`apply` and `pushConfig` configure Auth when enabling it and treat subsequent differences as overrides. `plan` reports only detectable changes. Passing `updateExisting: true` also resends declared credentials that Neon masks. Add `resendAuthSecrets: false` to approve visible changes without forcing a resend. `PushResult.notices` reports when a child branch skips root-only plugins.

If an Auth update fails partway through, `error.details.applied` lists completed changes. Review the remaining changes with `plan` before retrying. Custom `NeonApi` adapters need `getNeonAuthSettings` and `updateNeonAuthSettings` for policies with Auth settings.
