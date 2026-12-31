# @neondatabase/config-runtime

## 1.18.4

### Patch Changes

- Updated dependencies [d71ce81]
  - @neon/config@1.20.2

## 1.18.3

### Patch Changes

- @neon/config@1.20.1

## 1.18.2

### Patch Changes

- f2ff6ec: A prebuilt function (`--no-bundle`, or `bundler: "none"`) whose source has a file over 2 GiB fails with an error that names the file. Before, it failed with `File size (...) is greater than 2 GiB`.

## 1.18.1

### Patch Changes

- Updated dependencies [85919da]
  - @neon/config@1.20.0

## 1.18.0

### Minor Changes

- 0a9b692: Configure Managed Better Auth in `neon.ts` with Better Auth options such as `auth.emailAndPassword.requireEmailVerification`. Preview changes with `neon config plan` and apply them with `neon deploy`.

### Patch Changes

- Updated dependencies [0a9b692]
  - @neon/config@1.19.0

## 1.17.3

### Patch Changes

- 45a4069: `neon functions deploy --no-bundle` and `neon deploy` with `bundler: "none"` now preserve executable files in prebuilt Node.js functions. Mark a bundled tool executable before deploying it. The ZIP stores executable files as `0755` and other files as `0644`, without special permission bits. Redeploy the code to update an existing function.

  In `@neon/config-runtime`, the file map from `bundleAsIs` records each file's mode, and `zipFunctionBundle` and `buildFunctionBundle` write it. Bytes you replace or copy in that map ship without an executable bit, as an inline bundler's files always have.

- 4391f34: Python function deploys now support up to 262,144 files, the same limit as Node.js. The CLI writes ZIP64 archives starting at 65,535 files instead of rejecting them. Files keep their Unix modes as before, so console scripts stay executable.
  - @neon/config@1.18.2

## 1.17.2

### Patch Changes

- a9694b2: `neon deploy`, `neon config apply` and `pushConfig` preserve existing Data API settings omitted from `neon.ts` when updating other settings. The CLI confirmation shows only declared settings.

## 1.17.1

### Patch Changes

- @neon/config@1.18.1

## 1.17.0

### Minor Changes

- 651ee04: Add `search: true` to `neon.ts` to install Lakebase Search (the `lakebase_vector` and `lakebase_text` extensions, Postgres 16 or later) with `neon config apply`; `search: false` drops them with `--update-existing`. `neon config add search` and `neon init --services search` write the key, and `neon config status --search` and `config init --from-branch` read it from the branch.

### Patch Changes

- Updated dependencies [651ee04]
  - @neon/config@1.18.0

## 1.16.0

### Minor Changes

- 84791c3: Function archives may now be up to 256 MiB compressed, 1 GiB uncompressed and 262,144 files, the size and file-count limits Neon Functions accepts. Before uploading, the Neon CLI and `@neon/config-runtime` refused an archive over 10 MiB compressed, 64 MiB uncompressed or 4,096 files when it was packaged from a directory (`--no-bundle` or `bundler: "none"`), included staged native packages, or came from an inline bundler. `DEFAULT_ARCHIVE_LIMITS` has the new values, and an archive of 65,535 files or more is written as ZIP64, which the service requires above 65,535. `neon functions deploy` also gives the upload up to 12 minutes instead of 60 seconds, so a large archive is no longer cut off on a slower connection.
- a778316: Add a function from an existing project with `neon functions add <slug> --source <dir>`, the same command as `neon config add function`, which now takes a source directory as well as a handler file. A directory with an `index.ts`, `index.js` or `index.mjs` is declared as a Node function. A directory with a `pyproject.toml` is a Python function: the CLI reads the project once, without running it, finds its ASGI app and the framework that creates it (FastAPI, Starlette, Litestar, Quart, Django, Flask), and asks you to confirm the runtime, the framework, the `entrypoint` and a `build` command (Django proposes `python manage.py collectstatic --noinput`). What you confirm is written to `neon.ts` as `runtime: "python314"`, `entrypoint` and `build`, leaving out an entrypoint of `main:app`, which `neon.ts` defaults to. `--runtime`, `--entrypoint`, `--framework` and `--build`/`--no-build` answer the questions, and `-y` takes what was found. A Flask app is told how to wrap it with a2wsgi, a project without `uv.lock` is reminded to run `uv lock`, and creating `neon.ts` for a Python function installs no npm packages. Like `config add`, `neon functions add` needs no Neon account and makes no API calls; to read a Python project, the first run on a machine downloads uv and Python 3.14. It refuses to declare a Python function when the project's own `@neon/config` predates Python functions, since `neon.ts` would then stop loading.

  `@neon/config-runtime` exports what the CLI uses for this: `detectSourceRuntime`, `inspectPythonProject` and `ensureCliPython`.

- a778316: `neon functions new` scaffolds Python templates. A template whose `template.json` sets `"runtime": "python314"`, an `"entrypoint"` and the `"files"` of its uv project is copied into `functions/<slug>/` as it is and declared in `neon.ts` with `runtime: "python314"` and that entrypoint, which is left out when it is `main:app`, the default. Its install step runs `uv lock` with the CLI's own uv (the prompt, `--yes` and `--no-install` work as they do for npm dependencies), and creating `neon.ts` for it installs no npm packages. The CLI accepts these `template.json` fields before the published template schema lists them. `@neon/config-runtime` exports `ensureCliUv` and `PINNED_UV_VERSION`.
- a778316: Declare Python functions in `neon.ts`. A function definition takes a static `runtime` (`"nodejs24"` or `"python314"`; without one a function is Node, as before). A Python function names its ASGI app in `entrypoint`, as `module:attr` such as `"mysite.asgi:application"`. Without one it runs `"main:app"`, the `app` in `main.py` (exported as `DEFAULT_PYTHON_ENTRYPOINT`), the way a Node function's directory runs its `index.ts`. It can also set `build`, a shell command run before deploying. `FunctionDef` is now `NodeFunctionDef | PythonFunctionDef`, so the types and `defineConfig`'s validation agree on what goes together: a `python314` function can't set `bundler` or `externalPackages`, and `entrypoint` and `build` need `runtime: "python314"`. A function's runtime is fixed: the `branch` closure can restate it but not change it, and can't make a function Python. A resolved `python314` function always carries its `entrypoint` (`"main:app"` when left out), and `build` when set.

  `neon dev` can't run Python functions locally yet: it leaves `python314` functions out with a warning and serves the rest, rather than serving them as Node functions.

- a778316: Deploy Python functions. `neon deploy` packages each `runtime: "python314"` function in `neon.ts` and uploads it with that runtime. `neon functions deploy <slug>` stays the direct API call: it deploys one function from its flags alone and never reads `neon.ts`, so it does the same with or without one. `--runtime` defaults to `nodejs24`, as before; when that finds no Node entry file in a directory with a `pyproject.toml` or `main.py`, the error says to pass `--runtime python314`. With `--runtime python314` it packages `--src` (the uv project directory, by default the current one) with `--entrypoint` (the ASGI app as `module:attr`, by default `main:app`), an optional `--build` command and `--env`. The app is never searched for at deploy. A function's runtime can't change, so a deploy whose runtime differs from the one the function was first deployed with is refused before anything is uploaded.

  Packaging copies the function's directory (what git ignores stays out), runs its `build` command in the copy, installs its `uv.lock` dependencies for Linux arm64 with the CLI's pinned uv (`NEON_UV` overrides it), checks that the entrypoint's module is in the bundle, writes `.neon/function.json`, compiles bytecode, checks compiled code against the runtime's libraries, and ZIPs the result with each file's Unix mode, so console scripts stay executable. A bundle may be up to 256 MiB compressed, 1 GiB uncompressed and 65,534 files (the platform takes 262,144, but the CLI's ZIP writer can't record more than 65,534); one over a limit is refused before upload, naming its largest packages. The developer's directory is never written to.

  `@neon/config-runtime` exports `buildPythonFunctionBundle`, `pythonBundleOptionsFor` and `PYTHON_BUNDLE_LIMITS`, and `buildFunctionBundle` and `pushConfig` package `python314` functions rather than refusing them.

### Patch Changes

- Updated dependencies [a778316]
- Updated dependencies [a778316]
- Updated dependencies [a778316]
  - @neon/config@1.17.0

## 1.15.0

### Minor Changes

- 70f7df6: A Function env declaration in `neon.ts` takes `type: "secret" | "config"`. `"secret"` stays the default. `neon deploy` and `neon config apply` deploy `type: "config"` variables as readable config variables, and `neon config plan` lists them on `config set` and `config unset` lines. `neon functions get --list-env-variables` names its column `Type`.

### Patch Changes

- Updated dependencies [70f7df6]
  - @neon/config@1.16.0

## 1.14.14

### Patch Changes

- Updated dependencies [c1ad15b]
  - @neon/config@1.15.0

## 1.14.13

### Patch Changes

- 46d09a3: `neon deploy`, `neon config apply`, and `pushConfig` no longer fail intermittently with `Neon Auth already exists for this branch` when `neon.ts` enables both `auth` and `dataApi`.
- Updated dependencies [46d09a3]
  - @neon/config@1.14.22

## 1.14.12

### Patch Changes

- e9e973b: Exclude `*.test-d.*` type-test files from the published build so the package tarball no longer ships `run-hook.test-d` or bundled Vitest dependencies (`vitest`, `@vitest/*`, `chai`, `expect-type`, `loupe`, `tinyrainbow`).
- Updated dependencies [77b736a]
  - @neon/config@1.14.21

## 1.14.11

### Patch Changes

- Updated dependencies [7f673d2]
  - @neon/config@1.14.20

## 1.14.10

### Patch Changes

- @neon/config@1.14.19

## 1.14.9

### Patch Changes

- @neon/config@1.14.18

## 1.14.8

### Patch Changes

- @neon/config@1.14.17

## 1.14.7

### Patch Changes

- 43d9513: `neon deploy`, `neon config apply`, and `pushConfig` no longer report a Realtime conflict on every run when `neon.ts` sets `allowedOrigins: ["*"]`. Neon stores `["*"]` as an empty list, and both allow every origin, so the two now count as the same setting.
- Updated dependencies [43d9513]
  - @neon/config@1.14.16

## 1.14.6

### Patch Changes

- @neon/config@1.14.15

## 1.14.5

### Patch Changes

- @neon/config@1.14.14

## 1.14.4

### Patch Changes

- eb66279: `neon env pull` and the pull in `link` / `checkout` now remove `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_ENDPOINT_URL_S3` when they hold another branch's Neon Object Storage credentials and the pulled branch lists no buckets, and print a warning that names the bucket list's response. Previously they stayed in the file and pointed the app at the other branch's buckets. `pullConfig` reports a failed bucket read it treats as "no buckets" as `bucketsUnavailable`, and the error `previewUnavailableError` returns keeps the Neon API message on `details.neonMessage`.
- Updated dependencies [eb66279]
  - @neon/config@1.14.13

## 1.14.3

### Patch Changes

- @neon/config@1.14.12

## 1.14.2

### Patch Changes

- @neon/config@1.14.11

## 1.14.1

### Patch Changes

- @neon/config@1.14.10

## 1.14.0

### Minor Changes

- 8c094a6: `neon config plan` and `neon deploy` list the env keys each function deploy sets and unsets under its `function <slug>` line, so a declared variable that `neon.ts` read as unset is visible before it is removed. `pushConfig` reports the same key names as `envSet` and `envUnset` in the `details` of each `function:<slug>` change.

## 1.13.1

### Patch Changes

- @neon/config@1.14.9

## 1.13.0

### Minor Changes

- 438d8c2: `neon deploy`, `neon checkout`, `neon config apply`, and `apply()` now wait for every function deployment they submit to finish building before reporting success, and fail with the platform's reason when a build fails. Previously they returned while the build was still running, so the printed function URL answered 404 until it finished. `neon deploy --no-wait` (and `waitForFunctionBuilds: false` on `apply()`) keeps the previous behavior.

### Patch Changes

- Updated dependencies [438d8c2]
  - @neon/config@1.14.8

## 1.12.10

### Patch Changes

- @neon/config@1.14.7

## 1.12.9

### Patch Changes

- 6568f37: Deploying a Function from `neon.ts` now sets the display name declared in `functions.<slug>.name`, and resets a name changed elsewhere back to it. Before, the deployed Function kept its slug as its name. A name made only of whitespace is now rejected when `neon.ts` loads, since the Functions API refuses it.
- Updated dependencies [6568f37]
  - @neon/config@1.14.6

## 1.12.8

### Patch Changes

- @neon/config@1.14.5

## 1.12.7

### Patch Changes

- dfc9ebe: `pullConfig` and `inspect` report a branch's Realtime allowed origins: `config.preview.realtime` is `{ allowedOrigins: [...] }` when the branch lists origins, and stays `true` when the list is empty.
  - @neon/config@1.14.4

## 1.12.6

### Patch Changes

- @neon/config@1.14.3

## 1.12.5

### Patch Changes

- @neon/config@1.14.2

## 1.12.4

### Patch Changes

- @neon/config@1.14.1

## 1.12.3

### Patch Changes

- 7aac645: `neon deploy` no longer re-enables a trigger disabled with `neon triggers disable`, or turns on triggers a child branch inherits disabled, when `neon.ts` omits `enabled`. Set `enabled: true` or `enabled: false` to have every apply enforce that state. `neon config plan` and `neon deploy` now list each trigger field they change, for example `cron  0 3 * * * → */30 * * * *`. `ResolvedFunctionTrigger.enabled` is `undefined` when `neon.ts` omits it.
- Updated dependencies [7aac645]
  - @neon/config@1.14.0

## 1.12.2

### Patch Changes

- @neon/config@1.13.2

## 1.12.1

### Patch Changes

- @neon/config@1.13.1

## 1.12.0

### Minor Changes

- aba0b8d: A Function `env` value in `neon.ts` can be a declaration instead of a string: `{ value: process.env.X, required: true }`, with `required: false` or `required: "default-branch"` for a value that may be unset, and `onUndefined: "skip"` to keep the deployed value instead of removing it. A declaration's value is checked only when `neon deploy`, `neon dev`, or `parseEnv` needs it, so importing `neon.ts` (from app code or another Function) no longer fails on a secret it does not hold.

### Patch Changes

- Updated dependencies [aba0b8d]
  - @neon/config@1.13.0

## 1.11.9

### Patch Changes

- @neon/config@1.12.1

## 1.11.8

### Patch Changes

- Updated dependencies [c736518]
  - @neon/config@1.12.0

## 1.11.7

### Patch Changes

- @neon/config@1.11.3

## 1.11.6

### Patch Changes

- @neon/config@1.11.2

## 1.11.5

### Patch Changes

- @neon/config@1.11.1

## 1.11.4

### Patch Changes

- Updated dependencies [3833f9f]
  - @neon/config@1.11.0

## 1.11.3

### Patch Changes

- @neon/config@1.10.3

## 1.11.2

### Patch Changes

- Updated dependencies [9807763]
  - @neon/config@1.10.2

## 1.11.1

### Patch Changes

- @neon/config@1.10.1

## 1.11.0

### Minor Changes

- 02fa3c4: Model the auth provider a live Data API was created with. `NeonDataApiSnapshot` carries `authProvider` (`neon_auth` / `external` / `none`) and the external wiring (`jwksUrl`, `providerName`, `jwtAudience`) when the API reports them. `pullConfig` emits `dataApi: { authProvider: "external", … }` for such a Data API (and for one with an unreported provider on a branch without Neon Auth) instead of a bare `true`, so a pulled policy no longer declares Neon Auth over a Data API that never used it.

### Patch Changes

- Updated dependencies [02fa3c4]
  - @neon/config@1.10.0

## 1.10.5

### Patch Changes

- @neon/config@1.9.6

## 1.10.4

### Patch Changes

- @neon/config@1.9.5

## 1.10.3

### Patch Changes

- @neon/config@1.9.4

## 1.10.2

### Patch Changes

- @neon/config@1.9.3

## 1.10.1

### Patch Changes

- Updated dependencies [8ac70da]
  - @neon/config@1.9.2

## 1.10.0

### Minor Changes

- d123ab5: Neon Realtime works against the production API. `neon realtime` (including `neon realtime subscribe`), `neon config add realtime`, `--services realtime`, and `preview.realtime` in `neon.ts` no longer require `NEON_API_HOST` to point at staging, and `neon env pull`, `neon config status`, and `neon dev` read the branch's Realtime state again. `pullConfig` and `inspect` read Realtime by default; pass `realtime: false` to skip it.

## 1.9.1

### Patch Changes

- aeff82c: Neon Realtime is staging-only for now. Outside `NEON_API_HOST` / `--api-host` pointing at `https://console-stage.neon.build/api/v2`, `neon realtime`, `neon subscribe`, `neon config add realtime`, `--services realtime`, and a `neon.ts` that declares `preview.realtime` fail with "Neon Realtime is coming soon!", and `neon env pull`, `neon config status`, and the env pull in `neon init` / `link` / `checkout` no longer read Realtime. `pullConfig` and `inspect` read Realtime only with `realtime: true`.
  - @neon/config@1.9.1

## 1.9.0

### Minor Changes

- 33325b3: Add Realtime as a branch-level preview feature in `neon.ts`. `neon init --services realtime` and `neon config add realtime [--allowed-origin <origin>]` declare it for plan and deploy, while `neon realtime enable` and `neon realtime disable` manage the selected branch directly.
- 5e276fd: Expose the Realtime WebSocket URL and server-only secret through `@neon/env` and `neon env pull`. Config-aware pulls wait for asynchronous Realtime provisioning before returning `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`; applications derive the database name from `DATABASE_URL`.

### Patch Changes

- Updated dependencies [33325b3]
- Updated dependencies [5e276fd]
  - @neon/config@1.9.0

## 1.8.1

### Patch Changes

- Updated dependencies [bb25e72]
  - @neon/config@1.8.7

## 1.8.0

### Minor Changes

- 615f02a: `apply()` accepts `confirm` and `beforeMutations`, and the `confirm` context carries `overrides`: the settings that would be overridden, as current → desired. `beforeMutations` runs once after confirmation and before the first change. `PushAbortedError` names the `--allow-protected` flag.

### Patch Changes

- Updated dependencies [615f02a]
  - @neon/config@1.8.6

## 1.7.7

### Patch Changes

- Updated dependencies [755e04c]
  - @neon/config@1.8.5

## 1.7.6

### Patch Changes

- @neon/config@1.8.4

## 1.7.5

### Patch Changes

- 5c5e0b6: `neon deploy` / `neon config apply` make two fewer requests and start their first reads together, so they finish sooner. `neon config plan` and `neon env pull` benefit too. `pushConfig()`, `apply()`, and `plan()` in `@neon/config-runtime` start the project, branch, and endpoint reads together; their results and errors are unchanged.

## 1.7.4

### Patch Changes

- be16e76: `neon status` / `neon config status` start the project, branch, endpoint, and database reads together, so they return faster, and the table output shows a readable summary plus function, bucket, and credential tables instead of raw JSON. `inspect()` and `pullConfig()` in `@neon/config-runtime` start those reads together; their results and errors are unchanged. JSON, YAML, and `--config-json` output is unchanged.

## 1.7.3

### Patch Changes

- @neon/config@1.8.3

## 1.7.2

### Patch Changes

- @neon/config@1.8.2

## 1.7.1

### Patch Changes

- @neon/config@1.8.1

## 1.7.0

### Minor Changes

- 64062a6: Add `runHook` and `runShellHook` to execute the lifecycle hooks declared under `experimental.hooks` in `neon.ts` (function or shell-command form), plus the `HookExecutionError` class and `RunHookOptions` type.

### Patch Changes

- Updated dependencies [64062a6]
  - @neon/config@1.8.0

## 1.6.3

### Patch Changes

- @neon/config@1.7.3

## 1.6.2

### Patch Changes

- Updated dependencies [375351b]
  - @neon/config@1.7.2

## 1.6.1

### Patch Changes

- Updated dependencies [fe4070e]
  - @neon/config@1.7.1

## 1.6.0

### Minor Changes

- 626b3c7: Declare Function triggers as a top-level keyed map in neon.ts. Nested `functions.*.triggers` is removed. `storage_object_created` is supported alongside `schedule`. `neon triggers create --bucket` creates a storage trigger.

### Patch Changes

- Updated dependencies [626b3c7]
  - @neon/config@1.7.0

## 1.5.0

### Minor Changes

- 6fffc2a: AI Gateway, Functions, and Object Storage in neon.ts are GA as top-level `aiGateway`, `functions`, and `buckets`. The same keys still work under `preview` (deprecated); `neon config apply` / `deploy` warn that they can be lifted.

### Patch Changes

- Updated dependencies [6fffc2a]
  - @neon/config@1.6.0

## 1.4.1

### Patch Changes

- @neon/config@1.5.1

## 1.4.0

### Minor Changes

- 7d4b4ee: Declare function custom domains in neon.ts. The static list applies on the default branch; other branches need an explicit list. `plan` / `apply` register or retarget them and print CNAME targets.

### Patch Changes

- Updated dependencies [7d4b4ee]
  - @neon/config@1.5.0

## 1.3.3

### Patch Changes

- @neon/config@1.4.3

## 1.3.2

### Patch Changes

- Updated dependencies [0607d8e]
  - @neon/config@1.4.2

## 1.3.1

### Patch Changes

- @neon/config@1.4.1

## 1.3.0

### Minor Changes

- e1e834a: `env pull` / `fetchEnv` reveal the platform default AI Gateway and object-storage credentials instead of minting a combined branch credential. `neon.ts` functions can declare schedule triggers that apply after deploy.

### Patch Changes

- Updated dependencies [e1e834a]
  - @neon/config@1.4.0

## 1.2.4

### Patch Changes

- @neon/config@1.3.3

## 1.2.3

### Patch Changes

- @neon/config@1.3.2

## 1.2.2

### Patch Changes

- @neon/config@1.3.1

## 1.2.1

### Patch Changes

- Updated dependencies [676b559]
  - @neon/config@1.3.0

## 1.2.0

### Minor Changes

- fac2226: `neon.ts` `dataApi: false` disables the Data API on deploy. `neon claim create` sends the Data API create body from neon.ts, including an external JWKS.

### Patch Changes

- Updated dependencies [fac2226]
- Updated dependencies [c2030a5]
- Updated dependencies [09f01b9]
  - @neon/config@1.2.0

## 1.1.0

### Minor Changes

- 59a05ea: Add a per-function `bundler` option so a function's `source` can be shipped without esbuild.

  `neon.ts` functions accept `bundler`, defaulting to `"esbuild"`. A directory source is bundled from the first of `index.ts`, `index.js`, `index.mjs`. Set `"none"` to zip a prebuilt directory (or a single `index.mjs` / `index.js` file) as-is. `neon function deploy --no-bundle` is the CLI form. An inline `(fn) => Promise<FunctionBundle>` returns a file map. `externalPackages` remains esbuild-only.

### Patch Changes

- Updated dependencies [59a05ea]
  - @neon/config@1.1.0

## 1.0.5

### Patch Changes

- @neon/config@1.0.5

## 1.0.4

### Patch Changes

- @neon/config@1.0.4

## 1.0.3

### Patch Changes

- Updated dependencies [512baf3]
  - @neon/config@1.0.3

## 1.0.2

### Patch Changes

- @neon/config@1.0.2

## 1.0.1

### Patch Changes

- @neon/config@1.0.1

## 1.0.0

### Major Changes

- 3cb16e1: Stage the real files of a function's `externalPackages` into the deployed archive, so a
  package backed by a native binary works on Functions instead of failing at invoke. Each
  declared package is installed for the runtime target (linux-arm64, glibc) into a throwaway
  directory, traced for the files it actually reaches, and copied under `node_modules/` with
  its directory layout preserved. The user's own `node_modules` is never read for those files
  or modified.

  An entry with `includeFiles: false` is externalized and nothing is staged for it, which is
  the pre-existing behaviour. A function whose entries all opt out — or which declares none —
  produces a byte-identical archive to before.

  Deploys and `neon dev` now report a package that was bundled in, carries native code, and
  was never declared. The report is advisory and never fails a deploy: the evidence shows the
  package contains compiled code, not that this function reaches it, and a package with a
  working JavaScript fallback looks identical.

  Fixes version pinning for packages whose `exports` map does not list `./package.json`.
  `sharp` is one, so the version the user had installed was never read and the registry's
  latest was staged instead. Versions are now read from the package directory rather than
  through the resolver, and a package whose version still cannot be determined is reported
  instead of being staged silently.

### Patch Changes

- Updated dependencies [35299c4]
  - @neon/config@1.0.0

## 0.12.5

### Patch Changes

- Updated dependencies [4b9fd02]
  - @neon/config@0.14.1

## 0.12.4

### Patch Changes

- Updated dependencies [aa31410]
  - @neon/config@0.14.0

## 0.12.3

### Patch Changes

- @neon/config@0.13.2

## 0.12.2

### Patch Changes

- @neon/config@0.13.1

## 0.12.1

### Patch Changes

- Updated dependencies [4b37fc8]
  - @neon/config@0.13.0

## 0.12.0

### Minor Changes

- 3ade88e: Require an explicit `apiKey` — these packages no longer read `NEON_API_KEY` or `~/.config/neonctl/credentials.json`

  `@neon/config` is documented as the pure half of the config toolchain, and `@neon/env`'s root
  export as "never reads `process.env` or a file", but `createNeonApiFromOptions` reached for an
  ambient credential when none was passed. That made `inspect`, `plan`, `apply`, `pushConfig`,
  `pullConfig` and `fetchEnv` authenticate as whoever last ran `neon auth`, with no way for an
  embedder to opt out.

  `createNeonApiFromOptions(operation, { apiKey, apiHost })` now requires `apiKey` and throws
  `PLATFORM_MISSING_API_KEY` without one. It reads no environment variables and no files.
  `resolveApiKey` is removed from `@neon/config/v1`.

  `apiHost` is unchanged in spirit: still optional, still defaulting to production
  (`https://console.neon.tech/api/v2`). Only the ambient `NEON_API_HOST` lookup is gone — pass
  `apiHost` explicitly to target a non-production API.

  **If you were relying on the fallback**, resolve the key where you already know your users'
  conventions and pass it in:

  ```ts
  import { apply } from "@neon/config-runtime/v1";

  await apply(config, {
    projectId,
    branchId,
    apiKey: process.env.NEON_API_KEY, // your call, not the library's
  });
  ```

  The `neon` and `neon-env` CLIs are unaffected — both resolve the key themselves and always
  passed it explicitly. `neon-env`'s `--api-key` still defaults to `NEON_API_KEY` and then the
  Neon CLI's stored credentials, now via its own `resolveApiKey`.

### Patch Changes

- Updated dependencies [3ade88e]
  - @neon/config@0.12.0

## 0.11.0

### Minor Changes

- 123b57e: Add `externalPackages` to a `neon.ts` function, for dependencies esbuild cannot bundle

  A function's `source` is bundled at deploy time, and some packages cannot be bundled at all: a native `.node` addon has no esbuild loader, and a library may reference an optional peer dependency on a code path the function never takes. Both fail the deploy with a resolve or loader error naming the package, and neither is fixable from the function's own source — there was no way to opt a package out.

  `externalPackages` is that escape hatch, and the deploy-time counterpart of Next.js's `serverExternalPackages`:

  ```ts
  export default defineConfig({
    preview: {
      functions: {
        agent: {
          name: "Agent",
          source: "./functions/agent.ts",
          externalPackages: ["microsandbox", "@mongodb-js/zstd"],
        },
      },
    },
  });
  ```

  Every entry is passed to esbuild's `external`, so the import survives into the bundle instead of being followed. `neon deploy`, `neon config apply`, `buildFunctionBundle`, and `neon dev` all apply the same list, so a local run bundles like a deploy.

  **An external package is not resolvable at runtime.** The deployed archive is a single `index.mjs` with no `node_modules` beside it, so anything listed here throws `Cannot find module` if the function actually reaches it. The option unblocks an import that is never evaluated; it does not make a dependency usable. A dependency the handler actually calls has to be bundled — which a pure-JavaScript package can be, and a package backed by a native `.node` binary cannot, by any bundler.

  Entries are package names, optionally with a subpath (`pkg`, `@scope/pkg`, `pkg/sub`). A relative or absolute path is rejected at validation time.

### Patch Changes

- b8217bc: Name the database Lakebase Postgres, and stop calling Neon a platform

  Copy only, no behaviour change beyond one error message string.

  - `neon`: the npm description no longer says "Neon Serverless Postgres"; the README names the primitives the CLI manages.
  - `@neon/config` and `@neon/config-runtime`: "Config-as-Code for the Neon Platform" is now "Config-as-Code for Neon", in the npm descriptions, the README, and the `v1` doc comments.
  - `@neon/config`: the validation error `Invalid Neon platform config:` is now `Invalid Neon config:`. Anything matching on that string needs updating.
  - `neon-init`: `neon-init auth` is described as "Manage Neon authentication"; the signup prompt no longer calls Neon "a serverless Postgres provider"; two bootstrap template blurbs say Lakebase Postgres.
  - `neon-new`: README says "a claimable Lakebase Postgres database on Neon" — claimable databases are Neon-only, so the access path is named.

- Updated dependencies [b8217bc]
- Updated dependencies [123b57e]
  - @neon/config@0.11.0

## 0.10.1

### Patch Changes

- @neon/config@0.10.1

## 0.10.0

### Minor Changes

- 57461c9: Apply a `neon.ts` policy as part of creating a branch, so a rejected setting can't leave a half-configured branch behind — and keep pulled dotenv files out of git.

  `createBranch` used to create the branch and then push the policy onto it, so a setting Neon rejected (a plan-gated compute value, an out-of-range autoscaling limit) failed _after_ the branch existed: the branch stayed behind, `.neon` was never pinned, no env was pulled, and re-running `neon checkout` silently accepted the half-configured branch because checkout never reconciles a branch that already exists. Everything the policy can express in the create call — `parent`, `ttl`, `protected`, and compute settings — now rides along on it, and Neon validates the request as a whole, so a rejected value fails with no branch created and the API's own error. `result.applied` still reports those settings, described exactly like the changes a push applies, so folding them into the creation doesn't make them disappear from the summary (`neon checkout` prints them as a `parent → main` / `ttl → …` / `computeSettings.autoscalingLimitMaxCu → 2` diff).

  Services — Neon Auth, the Data API, buckets, and functions — are provisioned against an existing branch id and have no create-time equivalent, so that window stays open. It is now typed: `createBranch` throws `PartialBranchCreateError` (exported from `@neon/config` with `branchId` / `branchName` / `reason`, plus an `isPartialBranchCreateError` guard), and `neon checkout` uses it to pin the branch and pull its env before failing with the cause and both recovery paths (`neon deploy --update-existing`, or delete and check out again for a policy keyed on `!branch.exists`).

  `neon env pull` — including the pull bundled into `link` / `checkout` / `deploy` — now adds a dotenv file it creates to `.gitignore`, the same way the `.neon` context file is handled, so a live `DATABASE_URL` isn't one `git add -A` from being committed. Nothing is appended when an existing pattern such as `.env*` or `*.local` already covers the file, and a dotenv file that already existed is left alone.

### Patch Changes

- Updated dependencies [57461c9]
  - @neon/config@0.10.0

## 0.9.7

### Patch Changes

- @neon/config@0.9.6

## 0.9.6

### Patch Changes

- a89d6ca: Pull a branch's object-storage vars without a `neon.ts`. `pullConfig` now mirrors the branch's buckets into the resolvable config, so `neon dev` / `neon env pull` inject the S3-compatible `AWS_*` credentials for a branch that has a bucket even when there is no local `neon.ts` policy — matching how Neon Auth / the Data API already resolve from live branch state. Functions and the AI Gateway remain excluded (neither has branch-level state that can be faithfully read back).

## 0.9.5

### Patch Changes

- @neon/config@0.9.5

## 0.9.4

### Patch Changes

- Updated dependencies [3abe4f7]
  - @neon/config@0.9.4

## 0.9.3

### Patch Changes

- Updated dependencies [22d5cdd]
  - @neon/config@0.9.3

## 0.9.2

### Patch Changes

- @neon/config@0.9.2

## 0.9.1

### Patch Changes

- @neon/config@0.9.1

## 0.9.0

### Minor Changes

- Support Node.js >= 20.19 at runtime. Every published package now declares
  `engines.node: ">=20.19.0"` — the real floor of its dependency tree — instead of `>=22`, so the
  packages install and run cleanly on Node 20 without any dependency downgrades (`neonctl` moves
  from `>=20.18.1` to `>=20.19.0` to match `chokidar@5`). Contributing to the repo still requires
  Node 22 (pnpm + SDK codegen); see `CONTRIBUTING.md`.

### Patch Changes

- Updated dependencies
  - @neon/config@0.9.0

## 0.8.1

### Patch Changes

- Updated dependencies [1f77d97]
  - @neondatabase/config@0.8.1

## 0.8.0

### Minor Changes

- 101c4cb: Stop treating the AI Gateway as a provisionable branch resource. The AI Gateway is always available on a branch — it is credential-gated, not per-branch provisioned, and has no control-plane enable/disable/status route. Declaring `preview.aiGateway` in a `neon.ts` only means "mint a branch credential scoped `ai_gateway:invoke` and surface the gateway env vars (`OPENAI_*` / `NEON_AI_GATEWAY_*`)", which `@neondatabase/env` already does without touching any AI Gateway endpoint.

  Previously `plan` / `apply` / `status` (and the policy-gated `env pull`) probed `GET /projects/{p}/branches/{b}/ai-gateway` to diff an `enable-ai-gateway` step. That endpoint isn't part of the platform, so the probe failed with a `PLATFORM_FEATURE_UNAVAILABLE` error and broke commands that otherwise only needed `DATABASE_URL` / auth. Removed end to end:

  - **`@neondatabase/config`** — `NeonApi` no longer declares `getAiGatewayEnabled` / `enableAiGateway` / `disableAiGateway`; the `enable-ai-gateway` `PlanStep` and `RemotePreviewState.aiGatewayEnabled` are gone, and `diffConfig` never emits an AI Gateway step. `ResolvedPreviewConfig.aiGatewayEnabled` stays — it still drives the credential scope and env vars.
  - **`@neondatabase/config-runtime`** — `pushConfig` no longer probes or applies AI Gateway state, and `PulledPreview.aiGatewayEnabled` is removed from `pullConfig` / `inspect` (the gateway is not per-branch state to report).

  Consumers reading `PulledPreview.aiGatewayEnabled` (e.g. a CLI `config status` view) should drop it; `preview.aiGateway` continues to work in `neon.ts` exactly as before for env resolution.

- 0cabe8e: Add branch-scoped service credentials + object-storage / AI Gateway env (Preview).

  - `@neondatabase/config`: the `NeonApi` adapter gains `createCredential` / `listCredentials` / `revokeCredential` (the beta `…/credentials` endpoints) and `getProjectBranchStorage` (the beta `…/storage` endpoint → `s3_endpoint` / `region` / `force_path_style`), plus the `CredentialScope` / `CredentialPrincipalType` types, the `NeonCredentialSecret` / `NeonCredentialMeta` / `CreateCredentialInput` / `NeonBranchStorageSnapshot` shapes, and pure `deriveCredentialScopes` / `credentialScopesSatisfied` helpers.
  - `@neondatabase/env`: `fetchEnv` / `parseEnv` expose two new namespaces, mapped onto the **SDK-standard** env names so the AWS and OpenAI SDKs work from env alone:
    - `env.storage` (when `preview.buckets`) → `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, `AWS_REGION` (and `NEON_STORAGE_REGION`), `NEON_STORAGE_FORCE_PATH_STYLE`.
    - `env.aiGateway` (when `preview.aiGateway`) → `OPENAI_API_KEY`, `OPENAI_BASE_URL` (the branch gateway host + `/ai-gateway/openai/v1`).
    - The access keys come from a minted branch credential; the S3 endpoint/region/path-style come from `getProjectBranchStorage`. `functions:invoke` rides along on the credential's scopes when functions are also declared, but functions never mint a credential on their own. `fetchEnv` reuses the secrets already present in its env source (round-tripping the one-time `api_token` / `s3_secret_access_key`) and only re-mints when a needed secret is missing. Policies without `preview.buckets` / `preview.aiGateway` never touch the credentials/storage endpoints, so the Postgres / Auth / Data API path is unchanged.
  - `@neondatabase/config-runtime`: `pullConfig` / `inspect` report secret-free issued-credential metadata under `preview.credentials` (degrading to none when the endpoint is unavailable).

- b6efa3a: Give `neon.ts` config errors a precise, actionable message instead of a misleading catch-all.

  A bad function slug used to surface as `preview.functions.<slug>: Invalid key in record`, wrapped in a generic `Failed to evaluate … This is usually a TypeScript syntax error` hint — pointing users at a syntax bug that wasn't there. Two fixes:

  - `defineConfig` validation now hoists the real reason out of zod's `invalid_key` issue, so a rejected record key reports _why_ (e.g. `preview.functions.hello-world: function slug must be 1-20 lowercase letters and digits (no hyphens or other characters)`).
  - `loadConfigFromFile` surfaces a `PlatformError` thrown during evaluation verbatim (the config is invalid, not the TypeScript), reserving the "run it with tsx" hint for genuine syntax/runtime/missing-dependency failures.
  - An `undefined` function `env` value (typically a `process.env.X` referenced in `neon.ts` that is unset) used to surface as zod's opaque `preview.functions.hello.env.test: Invalid input: expected string, received undefined`. It now names the function and env key and points at the fix, e.g. `Environment variable "test" for function "hello" is undefined — its value (typically a process.env.*) is unset. Set it (e.g. add it to your .env) or provide a fallback like process.env.X ?? "".` (a non-`undefined` wrong type keeps zod's default message).

  Adds `isPlatformError`, a structural guard that recognises a `PlatformError` even across the jiti module-realm boundary (where `instanceof` fails), re-exported from `@neondatabase/config-runtime`.

- 11c14e6: Add a `createBranch` operation that provisions a branch from a `neon.ts` policy.

  `apply` always evaluated the policy as an _existing_ branch (`exists: true`), so a policy that
  gates creation-time tuning on `!branch.exists` (TTL, compute settings, `parent`) never applied
  it when a branch was first created — e.g. `neonctl checkout <new-name>`, which created a bare
  branch and then `apply`'d it. New `createBranch(config, { projectId, branchName })`:

  1. evaluates the policy with `exists: false`,
  2. creates the branch from the policy's `parent` (falling back to the project default), and
  3. reconciles the rest (TTL, compute, `protected`, Neon Auth, Data API, functions) onto it.

  Also adds a `branchExists?: boolean` option to `pushConfig` (defaults to `true`) that controls
  the `branch.exists` value passed to the policy — the mechanism `createBranch` uses to apply as
  a new branch.

- 9170128: Add a rich `dataApi` config to `neon.ts`: auth provider selection + reconcilable runtime settings.

  `dataApi` still accepts the boolean/toggle forms (`true` / `{}` / `{ enabled: true }`), but now also takes an object describing the integration:

  ```ts
  defineConfig({
    auth: true,
    dataApi: {
      authProvider: "neon", // default; "external" verifies a third-party IdP
      settings: { dbSchemas: ["public", "api"], dbMaxRows: 1000 },
    },
  });
  ```

  - **`authProvider`** is `"neon"` (default) or `"external"` (friendly values, mapped to the API's `neon_auth` / `external`). The external-IdP wiring (`jwksUrl`, `providerName`, `jwtAudience`) is only valid — and only typeable — on the `"external"` variant (the `"neon"` variant types those fields as `never`).
  - **`settings`** mirror the Neon API `DataAPISettings` in camelCase (`dbAggregatesEnabled`, `dbAnonRole`, `dbExtraSearchPath`, `dbMaxRows`, `dbSchemas`, `jwtRoleClaimKey`, `jwtCacheMaxLifetime`, `openapiMode`, `serverCorsAllowedOrigins`, `serverTimingEnabled`).
  - **A `"neon"` Data API requires Neon Auth.** Enforced both at author time and at runtime (zod cross-field check). When `dataApi` is enabled with Neon Auth but top-level `auth` is missing, the `dataApi` field's expected type carries a readable hint (`… requires `auth: true`, or use `dataApi: { authProvider: 'external', jwksUrl: ... }``) so the error points straight at the fix instead of an opaque `Type '…' is not assignable to type 'never'`. An `"external"` Data API does not require auth.
  - The auth wiring is set when the Data API is first **enabled** (carried on the create request) and is immutable afterward. Changing the runtime `settings` is reconciled as an **update** and requires `updateExisting` / `--update-existing`, like compute/TTL/`protected` drift.

  The `add_default_grants` / `skip_auth_schema` create-only flags are intentionally not exposed.

- b6efa3a: Fix `config apply` failing with HTTP 405 when creating a function.

  The Neon API has no standalone "create function" endpoint: the functions collection (`POST /projects/{p}/branches/{b}/functions`) only supports `GET`, and a function is created implicitly by its first deployment (`POST .../functions/{slug}/deployments`). Pushing a policy with a new function therefore tried a non-existent create call and failed with `HTTP 405`.

  - `@neondatabase/config`: remove `createBranchFunction` from the `NeonApi` interface, the real adapter, and the fake. `deployBranchFunction` now creates the function on first deploy. The `deploy-function` plan step carries a `functionExists` flag (the separate `create-function` `PlanStep` is gone).
  - `@neondatabase/config-runtime`: `pushConfig` emits a single `deploy-function` step per function and reports it as a `create` (first deploy) or `update` (re-deploy) based on `functionExists`, instead of a separate create + deploy.

- 3fbf556: Remove the function `memoryMib` setting entirely.

  **Breaking.** Function memory is no longer user-configurable from `neon.ts` or the deploy
  API surface — it is fixed by the platform policy.

  - `@neondatabase/config`: drop `FunctionMemoryMib`, remove `memoryMib` from `FunctionTuning`,
    `ResolvedFunctionConfig`, and `DeployFunctionInput`. The real NeonApi adapter no longer
    sends a `memory_mib` form field.
  - `@neondatabase/config-runtime`: stop threading `memoryMib` through plan/apply steps.
  - A `neon.ts` that sets `branch.preview.functions[slug].memoryMib` is now a type error and
    is rejected by the schema.

- 0d4c973: Reshape `defineConfig` into a static existential set + a tuning-only `branch` closure.

  **Breaking.** `defineConfig` now takes an **object**, not a function:

  ```ts
  export default defineConfig({
    auth: true,
    dataApi: false,
    preview: {
      aiGateway: false,
      functions: {
        hello: {
          name: "Hello",
          source: "./functions/hello.ts",
          dev: { port: 8787 },
        },
      },
      buckets: { uploads: { access: "public_read" } },
    },
    branch: (branch) => ({
      protected: branch.name === "main",
      preview: { functions: { hello: { memoryMib: 1024 } } },
    }),
  });
  ```

  - GA service toggles (`auth`, `dataApi`) and the beta `preview` block (`aiGateway`,
    `functions`, `buckets`) are **static and top-level**, so the secret set is known at the
    type level. `functions`/`buckets` are **records keyed by slug/name** (regex-enforced,
    dup-free).
  - The `branch` closure is **tuning-only** (`parent`/`ttl`/`protected`/`postgres` + per-function
    `memoryMib`/`runtime`), and is type-constrained to only reference declared function slugs.
    It cannot add or remove services or functions.
  - `resolveConfig` still returns the same `ResolvedBranchConfig`, so `diff`/`plan`/`apply`
    are unchanged at runtime. `pullConfig` now returns the new `Config` shape.
  - `@neondatabase/env`: `NeonEnv<C>` is derived directly from the static toggles, so it is
    exact. `parseEnv` drops the `branchName` argument and takes an optional **scope** — omit
    for external env, or pass a function slug to also get a typed `function` namespace of that
    function's declared env keys.

### Patch Changes

- f7ddc9d: Bundle function dependencies into the deploy archive.

  The default function bundler (`buildFunctionBundle`) ran esbuild with `--packages=external`, so npm dependencies were left as bare imports and never shipped. Since the Functions runtime has no `node_modules`, any function importing a third-party package failed to load at runtime (`Cannot find package '…'`).

  It now bundles dependencies into `index.mjs` (Node built-ins stay external on `platform: "node"`) and prepends a `createRequire` banner so bundled CommonJS dependencies work inside the ESM output (avoids `Dynamic require of "fs" is not supported`).

- b6efa3a: Trim noise from `plan` / `apply` change details. The `auth` / `dataApi` / `aiGateway` toggles no longer carry a `details` blob (they're plain branch on/off switches — the auto-derived `databaseName` was never policy-controlled, and `branchName` just repeats the command's target branch on every row). `bucket` / `function` changes keep their meaningful fields (`accessLevel`, `name`, `source`, `runtime`, …) but drop the redundant `branchName`. Plan and apply stay in sync.
- 6b4a26f: Stop generating a source map for deployed function bundles.

  `buildFunctionBundle` ran esbuild with `sourcemap: true`, shipping an `index.mjs.map` in every deploy archive. The Functions runtime does not run Node with source-map support, so the uploaded map is never consumed (a thrown error's stack still points into the minified `index.mjs`). It only inflated the archive, so it is no longer emitted.

- 11c14e6: Name the function bundle entry `index.mjs` instead of `out.js`.

  `buildFunctionBundle` emitted the esbuild output as `out.js` / `out.js.map`, but the Functions
  runtime imports the deploy archive's entry by the conventional `index.{js,mjs}` name — so a
  deployed function's zip had no importable module. The default bundler now emits
  `index.mjs` / `index.mjs.map`.

- b6efa3a: Surface each deployed function's invocation URL in `plan` / `apply` results.

  `pushConfig` now adds an `invocationUrl` to the `details` of every `function:<slug>` change in `PushResult.applied`, so callers (e.g. `neonctl deploy`) can show users where to call a function right after deploying it. The URL comes from the preview state already fetched for the diff; a function created by its first deployment in the same push triggers a single extra `listBranchFunctions` to learn its freshly-minted URL (best-effort — a failed re-list simply omits the URL).

- c57536b: Honor `NEON_API_HOST` / the new `apiHost` option when building the default Neon API client. `createNeonApiFromOptions` now resolves the host (explicit `apiHost` option → `NEON_API_HOST` env → production default), and `pullConfig`, `pushConfig`, `inspect`/`plan`/`apply`, and `fetchEnv` accept and forward an optional `apiHost`.
- Updated dependencies [101c4cb]
- Updated dependencies [0cabe8e]
- Updated dependencies [b6efa3a]
- Updated dependencies [9170128]
- Updated dependencies [4702726]
- Updated dependencies [11c14e6]
- Updated dependencies [b6efa3a]
- Updated dependencies [c57536b]
- Updated dependencies [5c7c006]
- Updated dependencies [101c4cb]
- Updated dependencies [b6efa3a]
- Updated dependencies [3fbf556]
- Updated dependencies [0d4c973]
  - @neondatabase/config@0.8.0

## 0.2.2

### Patch Changes

- Only probe the Preview features a policy declares, and don't let an unavailable Preview feature break read paths. `pushConfig` (`plan` / `apply`) now reads remote bucket / function / AI Gateway state **only** for the features the `neon.ts` policy uses — so it fails on a `PLATFORM_FEATURE_UNAVAILABLE` (404/503) only when the policy actually asks for that feature. `pullConfig` (`inspect`, and the env resolution behind `neon dev` / `neon env pull`) degrades an unavailable Preview feature to "none / disabled" instead of throwing, so env (DATABASE_URL + Auth / Data API) is still pulled.
- Updated dependencies
  - @neondatabase/config@0.2.1

## 0.2.1

### Patch Changes

- Updated dependencies [ff7103b]
  - @neondatabase/config@0.2.0

## 0.2.0

### Minor Changes

- 135a173: `apply` / `pushConfig` now accept an optional `bundleFunction` ({@link FunctionBundler}) so the caller can supply its own function bundler. When omitted, the default lazily `import()`s the esbuild-backed `buildFunctionBundle`, keeping esbuild out of `config-runtime`'s static module graph — so a consumer that injects its own bundler (e.g. neonctl, which already ships esbuild) never drags a second copy into its packaged snapshot. Exports the `FunctionBundler` type from `v1`.
- 5ddace9: `pullConfig` now reverse-engineers the branch's **Neon Auth** and **Data API** enablement into the returned `config` (`config.auth = {}` / `config.dataApi = {}` when each integration is enabled on the branch). Previously only branch/postgres settings and the `preview` block (buckets, functions, AI Gateway) were surfaced, so a config pulled from a branch with Auth or Data API enabled did not round-trip through `resolveConfig` / `fetchEnv` — and the matching `NEON_AUTH_BASE_URL` / `NEON_DATA_API_URL` secrets were never injected. Data API is enabled per branch + database, so `pullConfig` probes the branch's default database (`neondb`, else the first database) to detect it.

## 0.1.0

### Minor Changes

- Initial release of `@neondatabase/config-runtime` — the imperative runtime for `@neondatabase/config`. Reads a branch's live state, diffs a policy against it, applies changes, and bundles + deploys Neon Functions. Function bundling pulls in `esbuild`, so this is the package CLIs and CI import — keeping `esbuild` out of the dependency tree of anyone who only imports `defineConfig` from `neon.ts`.

  - `inspect` / `plan` / `apply` (Terraform-style), plus the lower-level `pushConfig` / `pullConfig` engine.
  - Preview features are applied **additively** (buckets and functions are created and the AI Gateway is enabled; nothing is auto-deleted), and `inspect` / `pullConfig` reports a branch's live Preview state.
  - `buildFunctionBundle` — bundles a function's `source` with esbuild and zips it for deploy.
