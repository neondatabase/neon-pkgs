# neon

## 9.26.0

### Minor Changes

- ebbb92e: `neon link --branch <name> --create` links a project and checks out a new branch in one step, also for a project that the same command creates with `--project-name` and `--region-id`.

### Patch Changes

- 8580c63: `neon checkout <name> --create` now creates the branch when none of the variables that your Functions require is set. It applies the rest of `neon.ts`, leaves out the Functions and their triggers, and names the variables in a warning. With `--env`, or with some of the variables set, a missing one is still an error.
- d3804db: `neon env pull`, `deploy`, `link`, `checkout` and the other commands that pull variables no longer write a `.env` file whose content stays the same. A dev server that watches the file, such as Vite, keeps running, and open pages keep their state.
- d71ce81: When Realtime isn't available for a project, the error of `neon deploy`, `neon env pull` and other commands names the project's region, says what to do and links to the availability by region, instead of asking you to check the project and the API key.
- Updated dependencies [d71ce81]
  - @neon/config@1.20.2
  - @neon/config-runtime@1.18.4

## 9.25.2

### Patch Changes

- f635bb4: A signed-in command whose request is answered 401 sends it once more after a second, because the Neon API can reject a valid token for a moment. Before, the CLI refreshed the login on the first 401. A 401 to an API key (`napi_…`) is still reported at once.
- Updated dependencies [6163211]
  - @neon/sdk@8.0.2
  - @neon/config@1.20.1
  - @neon/config-runtime@1.18.3

## 9.25.1

### Patch Changes

- f3618e5: Update `semver` and `diff` to versions that fix published security advisories.
- f2ff6ec: A prebuilt function (`--no-bundle`, or `bundler: "none"`) whose source has a file over 2 GiB fails with an error that names the file. Before, it failed with `File size (...) is greater than 2 GiB`.
- Updated dependencies [f2ff6ec]
  - @neon/config-runtime@1.18.2

## 9.25.0

### Minor Changes

- 85919da: `preview.realtime.allowedOrigins` in `neon.ts` can be a function of the branch that returns the list, such as `(branch) => branch.isDefault ? ["https://app.example.com"] : ["*"]`. With a function, `neon checkout` gives a new branch its own list instead of its parent's.

### Patch Changes

- b6438fc: `neon dev` no longer stops with `Cannot find package 'hono'` when the CLI was installed with `npm install --legacy-peer-deps`.
- f78d4e4: `neon dev` answers a request with a backslash in its path with 400, instead of passing it to the Function with a slash. This updates `hono` and `@hono/node-server` to versions that fix published security advisories.
- Updated dependencies [85919da]
  - @neon/config@1.20.0
  - @neon/config-runtime@1.18.1

## 9.24.0

### Minor Changes

- ec379e0: `neon env pull`, `neon dev`, and `fetchEnv` return `NEON_REALTIME_URL` as `https://`, the same value Neon Functions get, instead of `wss://`. This release of `@neon/realtime` opens either form as `wss://`. With `@neon/realtime` 0.3.0 or earlier, an `https://` URL leaves the client in `connecting` in Chrome before 125, Firefox before 124, and Safari before 17.3: upgrade `@neon/realtime`, or change the scheme to `wss://`.

### Patch Changes

- Updated dependencies [ec379e0]
  - @neon/realtime@0.3.1

## 9.23.0

### Minor Changes

- 0a9b692: Configure Managed Better Auth in `neon.ts` with Better Auth options such as `auth.emailAndPassword.requireEmailVerification`. Preview changes with `neon config plan` and apply them with `neon deploy`.

### Patch Changes

- 6b049e3: Avoid repeating billing guidance in spending-limit errors.
- Updated dependencies [0a9b692]
  - @neon/config@1.19.0
  - @neon/config-runtime@1.18.0

## 9.22.5

### Patch Changes

- 0a375f5: `neon mcp --category` now accepts `endpoints`, `snapshots`, `functions`, `storage`, and `realtime`, the five categories mcp.neon.tech serves that the CLI rejected.

## 9.22.4

### Patch Changes

- 1ecac1b: The browser now confirms when you’re signed in to the Neon CLI and makes it clear you can close the tab. A separate, optional prompt helps you set up Neon skills and the Neon MCP Server in your coding agent.
- 45a4069: `neon functions deploy --no-bundle` and `neon deploy` with `bundler: "none"` now preserve executable files in prebuilt Node.js functions. Mark a bundled tool executable before deploying it. The ZIP stores executable files as `0755` and other files as `0644`, without special permission bits. Redeploy the code to update an existing function.

  In `@neon/config-runtime`, the file map from `bundleAsIs` records each file's mode, and `zipFunctionBundle` and `buildFunctionBundle` write it. Bytes you replace or copy in that map ship without an executable bit, as an inline bundler's files always have.

- 4391f34: Python function deploys now support up to 262,144 files, the same limit as Node.js. The CLI writes ZIP64 archives starting at 65,535 files instead of rejecting them. Files keep their Unix modes as before, so console scripts stay executable.
- Updated dependencies [45a4069]
- Updated dependencies [4391f34]
- Updated dependencies [aaedecf]
  - @neon/config-runtime@1.17.3
  - @neon/sdk@8.0.1
  - @neon/config@1.18.2

## 9.22.3

### Patch Changes

- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [2a8cddc]
- Updated dependencies [aaa2980]
- Updated dependencies [aaa2980]
- Updated dependencies [84cb577]
- Updated dependencies [84cb577]
- Updated dependencies [27f64ff]
- Updated dependencies [080d984]
- Updated dependencies [aaa2980]
- Updated dependencies [1c71dec]
  - @neon/realtime@0.3.0

## 9.22.2

### Patch Changes

- ea8d50d: `neon checkout --project-id` now writes the target project's organization to `.neon` when switching projects and removes the previous organization for personal projects. If `.neon` already lists the wrong organization, run `neon link --project-id <id> --branch <branch> --no-env-pull` to repair it without updating local env files.
- a9694b2: `neon deploy`, `neon config apply` and `pushConfig` preserve existing Data API settings omitted from `neon.ts` when updating other settings. The CLI confirmation shows only declared settings.
- 770d2d4: `neon dev` now removes inherited variables such as `constructor` and `toString` when their optional `neon.ts` declarations resolve to an empty or undefined value. `onUndefined: "skip"` keeps the inherited value.
- 22d352c: `neon env pull` now rejects an empty `--file` argument instead of updating the default dotenv file. The summary keeps paths like `..env` and `..app/.env` relative to the working directory.
- 91d9565: `neon config init` preserves quotes and backslashes in generated settings. Line breaks in branch and function names no longer prevent `neon.ts` from loading.
- Updated dependencies [a9694b2]
  - @neon/config-runtime@1.17.2

## 9.22.1

### Patch Changes

- 54c3cbc: `neon deploy --env` and every other command that reads a dotenv file now drop a `#` comment that follows a value, as dotenv and `node --env-file` do: `KEY="value" # note` reads as `value` and `PORT=587 # TLS` as `587`. A `#` after whitespace starts a comment even right after `=`, so `TITLE=Issue #5` now reads as `Issue` and `COLOR= #fff` as empty; quote the value to keep it (`TITLE="Issue #5"`). A `#` with no whitespace before it stays in an unquoted value, so `p#ss` still reads as `p#ss`.

## 9.22.0

### Minor Changes

- 8ae4276: Add `neon logs loki --step` for the spacing between histogram points, as seconds (`60`) or a Prometheus duration (`1m`).

### Patch Changes

- Updated dependencies [cccecff]
  - @neon/sdk@8.0.0
  - @neon/config@1.18.1
  - @neon/config-runtime@1.17.1

## 9.21.0

### Minor Changes

- 651ee04: Add `search: true` to `neon.ts` to install Lakebase Search (the `lakebase_vector` and `lakebase_text` extensions, Postgres 16 or later) with `neon config apply`; `search: false` drops them with `--update-existing`. `neon config add search` and `neon init --services search` write the key, and `neon config status --search` and `config init --from-branch` read it from the branch.

### Patch Changes

- Updated dependencies [651ee04]
  - @neon/config@1.18.0
  - @neon/config-runtime@1.17.0

## 9.20.0

### Minor Changes

- 84791c3: Function archives may now be up to 256 MiB compressed, 1 GiB uncompressed and 262,144 files, the size and file-count limits Neon Functions accepts. Before uploading, the Neon CLI and `@neon/config-runtime` refused an archive over 10 MiB compressed, 64 MiB uncompressed or 4,096 files when it was packaged from a directory (`--no-bundle` or `bundler: "none"`), included staged native packages, or came from an inline bundler. `DEFAULT_ARCHIVE_LIMITS` has the new values, and an archive of 65,535 files or more is written as ZIP64, which the service requires above 65,535. `neon functions deploy` also gives the upload up to 12 minutes instead of 60 seconds, so a large archive is no longer cut off on a slower connection.
- a778316: Add a function from an existing project with `neon functions add <slug> --source <dir>`, the same command as `neon config add function`, which now takes a source directory as well as a handler file. A directory with an `index.ts`, `index.js` or `index.mjs` is declared as a Node function. A directory with a `pyproject.toml` is a Python function: the CLI reads the project once, without running it, finds its ASGI app and the framework that creates it (FastAPI, Starlette, Litestar, Quart, Django, Flask), and asks you to confirm the runtime, the framework, the `entrypoint` and a `build` command (Django proposes `python manage.py collectstatic --noinput`). What you confirm is written to `neon.ts` as `runtime: "python314"`, `entrypoint` and `build`, leaving out an entrypoint of `main:app`, which `neon.ts` defaults to. `--runtime`, `--entrypoint`, `--framework` and `--build`/`--no-build` answer the questions, and `-y` takes what was found. A Flask app is told how to wrap it with a2wsgi, a project without `uv.lock` is reminded to run `uv lock`, and creating `neon.ts` for a Python function installs no npm packages. Like `config add`, `neon functions add` needs no Neon account and makes no API calls; to read a Python project, the first run on a machine downloads uv and Python 3.14. It refuses to declare a Python function when the project's own `@neon/config` predates Python functions, since `neon.ts` would then stop loading.

  `@neon/config-runtime` exports what the CLI uses for this: `detectSourceRuntime`, `inspectPythonProject` and `ensureCliPython`.

- de2c996: `neon functions deploy --config-var KEY=VALUE` sets a readable config variable, whose value the API returns and `neon functions get <slug> --list-env-variables` prints. It's repeatable, and `--config-var KEY=` deletes the variable. `--env` keeps setting write-only secrets, and one name can't go to both flags. A name that's already a secret is refused (HTTP 409 `secret_reclassified`): remove it with `--env NAME=` first, then set it with `--config-var` in a later deploy. The hidden `--config KEY=VALUE` flag that shipped in 9.18.0 is now `--config-var`, and `--config` fails with an error that says so.
- a778316: `neon functions new` scaffolds Python templates. A template whose `template.json` sets `"runtime": "python314"`, an `"entrypoint"` and the `"files"` of its uv project is copied into `functions/<slug>/` as it is and declared in `neon.ts` with `runtime: "python314"` and that entrypoint, which is left out when it is `main:app`, the default. Its install step runs `uv lock` with the CLI's own uv (the prompt, `--yes` and `--no-install` work as they do for npm dependencies), and creating `neon.ts` for it installs no npm packages. The CLI accepts these `template.json` fields before the published template schema lists them. `@neon/config-runtime` exports `ensureCliUv` and `PINNED_UV_VERSION`.
- a778316: Load a `neon.ts` in a repository without `node_modules`. When the config's directory can't resolve an installed `@neon/config`, the `import { defineConfig } from "@neon/config/v1"` at its top (and an import of `@neon/config` itself) now gets the copy that loads the file, which is the one bundled with the CLI. Before, the load failed with "Cannot find module '@neon/config/v1'", so every repository needed `npm install @neon/config` even when it held no JavaScript, such as one with only Python functions. A project that has `@neon/config` installed keeps using its own copy, exactly as before. A `neon.js` or `neon.mjs` without an installed copy is now loaded through jiti too, because Node's own `import()` can't substitute a module.
- a778316: Declare Python functions in `neon.ts`. A function definition takes a static `runtime` (`"nodejs24"` or `"python314"`; without one a function is Node, as before). A Python function names its ASGI app in `entrypoint`, as `module:attr` such as `"mysite.asgi:application"`. Without one it runs `"main:app"`, the `app` in `main.py` (exported as `DEFAULT_PYTHON_ENTRYPOINT`), the way a Node function's directory runs its `index.ts`. It can also set `build`, a shell command run before deploying. `FunctionDef` is now `NodeFunctionDef | PythonFunctionDef`, so the types and `defineConfig`'s validation agree on what goes together: a `python314` function can't set `bundler` or `externalPackages`, and `entrypoint` and `build` need `runtime: "python314"`. A function's runtime is fixed: the `branch` closure can restate it but not change it, and can't make a function Python. A resolved `python314` function always carries its `entrypoint` (`"main:app"` when left out), and `build` when set.

  `neon dev` can't run Python functions locally yet: it leaves `python314` functions out with a warning and serves the rest, rather than serving them as Node functions.

- a778316: Deploy Python functions. `neon deploy` packages each `runtime: "python314"` function in `neon.ts` and uploads it with that runtime. `neon functions deploy <slug>` stays the direct API call: it deploys one function from its flags alone and never reads `neon.ts`, so it does the same with or without one. `--runtime` defaults to `nodejs24`, as before; when that finds no Node entry file in a directory with a `pyproject.toml` or `main.py`, the error says to pass `--runtime python314`. With `--runtime python314` it packages `--src` (the uv project directory, by default the current one) with `--entrypoint` (the ASGI app as `module:attr`, by default `main:app`), an optional `--build` command and `--env`. The app is never searched for at deploy. A function's runtime can't change, so a deploy whose runtime differs from the one the function was first deployed with is refused before anything is uploaded.

  Packaging copies the function's directory (what git ignores stays out), runs its `build` command in the copy, installs its `uv.lock` dependencies for Linux arm64 with the CLI's pinned uv (`NEON_UV` overrides it), checks that the entrypoint's module is in the bundle, writes `.neon/function.json`, compiles bytecode, checks compiled code against the runtime's libraries, and ZIPs the result with each file's Unix mode, so console scripts stay executable. A bundle may be up to 256 MiB compressed, 1 GiB uncompressed and 65,534 files (the platform takes 262,144, but the CLI's ZIP writer can't record more than 65,534); one over a limit is refused before upload, naming its largest packages. The developer's directory is never written to.

  `@neon/config-runtime` exports `buildPythonFunctionBundle`, `pythonBundleOptionsFor` and `PYTHON_BUNDLE_LIMITS`, and `buildFunctionBundle` and `pushConfig` package `python314` functions rather than refusing them.

### Patch Changes

- Updated dependencies [84791c3]
- Updated dependencies [a778316]
- Updated dependencies [a778316]
- Updated dependencies [a778316]
- Updated dependencies [a778316]
- Updated dependencies [a778316]
- Updated dependencies [a778316]
  - @neon/config-runtime@1.16.0
  - @neon/config@1.17.0

## 9.19.3

### Patch Changes

- 621f3d8: The `logs.loki.queryRange` tool description and `neon logs loki --help` now document `sum by (...) (count_over_time(...))` count queries and string metadata filters such as `{entity_type="pg_endpoint"} | log_source="postgres"`. The tool's output schema types the `matrix` that count queries return.

## 9.19.2

### Patch Changes

- CLI telemetry records the referring docs page or skill from `--referrer=<slug>` or `NEON_REFERRER`, for example `neon init --referrer=pglite`. The flag is hidden from `--help`.

## 9.19.1

### Patch Changes

- 975e2a3: `neon skills`, `neon skills update`, `neon init`, and `neon bootstrap` run the skills CLI and its dependencies from releases at least 7 days old, so installs succeed behind registries and proxies that enforce a release cooldown. Stricter npm `before` or `min-release-age` settings still apply, and npm's `offline` setting skips the flag.

## 9.19.0

### Minor Changes

- 70f7df6: A Function env declaration in `neon.ts` takes `type: "secret" | "config"`. `"secret"` stays the default. `neon deploy` and `neon config apply` deploy `type: "config"` variables as readable config variables, and `neon config plan` lists them on `config set` and `config unset` lines. `neon functions get --list-env-variables` names its column `Type`.

### Patch Changes

- d03c907: When you are signed out, `neon init -y --project-name <name> --region-id <region>` now also suggests `neon claim create` with that name and region. `neon link --project-name <name> --region-id <region>` run without a terminal suggests the same, instead of a bare `neon claim create` that created the project in the default region.
- Updated dependencies [70f7df6]
- Updated dependencies [bee0bd2]
  - @neon/config@1.16.0
  - @neon/config-runtime@1.15.0
  - @neon/sdk@7.24.1

## 9.18.0

### Minor Changes

- 4f763b7: `neon functions get --list-env-variables` now lists each variable with its class (`secret` or `config`) and, for config variables, its value.

## 9.17.0

### Minor Changes

- c1ad15b: `envFiles` in `neon.ts` lists the env files, relative to `neon.ts`, that `neon env pull` and the pull in `neon link`, `neon checkout`, and `neon deploy` write, as an array or as a function of the pulled branch such as `(branch) => branch.isProtected ? ["apps/web/.env.local"] : ["apps/web/.env.local", "packages/database/.env"]`. A file the list leaves out keeps what an earlier pull wrote, so avoid lists where a framework loads that file over a listed one.

### Patch Changes

- Updated dependencies [c1ad15b]
  - @neon/config@1.15.0
  - @neon/config-runtime@1.14.14

## 9.16.2

### Patch Changes

- 46d09a3: `neon deploy`, `neon config apply`, and `pushConfig` no longer fail intermittently with `Neon Auth already exists for this branch` when `neon.ts` enables both `auth` and `dataApi`.
- Updated dependencies [46d09a3]
  - @neon/config@1.14.22
  - @neon/config-runtime@1.14.13

## 9.16.1

### Patch Changes

- Updated dependencies [e9e973b]
- Updated dependencies [77b736a]
- Updated dependencies [77b736a]
  - @neon/config-runtime@1.14.12
  - @neon/config@1.14.21
  - @neon/sdk@7.24.0

## 9.16.0

### Minor Changes

- 8982c10: `neon claim create --service realtime` and `preview.realtime` in `neon.ts` now provision Neon Realtime on an unclaimed project, including `allowedOrigins`, and `neon env pull` and `neon deploy` handle Realtime there. `env pull` writes `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`. Realtime is available in aws-us-east-2, aws-us-east-1, aws-eu-central-1, and aws-ap-southeast-1.
- 52fcea3: Extend `org(s) spending-limit` with `set --amount`, `--suspend-on-limit[=false]`, and `disable`, preserving `get`, `set <usd>`, and `delete`, with support for table, JSON, and YAML status output. New limits default to service suspension when available; amount-only updates to existing limits preserve their saved setting. Use `--suspend-on-limit=false` for notifications only. Disabling uses the atomic bodyless POST endpoint to retain the current notification amount, including concurrent changes or deletion, and requires server support, with standard safe-response retries and authentication recovery but no legacy fallback. Report asynchronous acknowledgements, current-invoice usage, warnings, and monitoring delay, and show actionable Organization Billing guidance for spending-limit denials across existing commands. Both amount forms validate and print the same state. Reject suspension flag literals other than true or false, retain raw API responses in JSON/YAML, and explain notification-only saves when suspension is unavailable for the organization. Limits save successfully before current-invoice usage is observed, retaining the amount and enabled setting. Enabled limits awaiting an evaluable current-invoice usage observation have null usage and observation time with pending limit and enforcement status until evaluation; new notification-only limits have limit status off. Existing unexpired blocks stay reached while usage is unavailable. Increases and disables need no fresh observation and retain existing recovery behavior, including safe increases using the last observation to stay active or await recovery acknowledgement. Remove the obsolete usage-specific 503 refusal hint while keeping transient retries.

### Patch Changes

- 730199c: Require both stdin and stdout to be interactive terminals (and non-structured output where `-o json`/`-o yaml` applies) before opening interactive prompts across `projects`, `claim`, `profile`, `bootstrap`, `checkout`, `config`, and `git`. Non-interactive refusals exit non-zero (including `neon git cleanup --prune-neon-branches`) with `No interactive terminal.` errors.

## 9.15.5

### Patch Changes

- 0881f4c: `neon bucket object list` no longer prints "No objects found." under the folder list when every object in the listed level sits inside a folder. The message now appears only when the listing is empty.
- 661bb85: A command that the CLI retries after refreshing an expired sign-in or completing an SSO step-up now runs with its original arguments. Before, the retry of a subcommand with a required argument, such as `neon branches delete <id|name>`, failed with "Not enough non-option arguments".
- 89bdbca: Fix the standalone `neon` binaries failing to evaluate `neon.ts` or `neon.mjs`, so `neon env pull`, `neon config plan`, and the other commands that read the project config work in them.
- 7596337: When a host answers with a 2xx HTML page instead of the Neon API, for example an `--api-host` that points at a web app or a proxy page, `@neon/sdk` now returns a `NeonClientError` that names the URL. `neon projects list` prints that error instead of crashing with a `TypeError`, and commands such as `neon orgs list` no longer print empty results.
- 4df2e7f: When `neon init`, `neon config init`, `neon config add`, or `neon functions new` cannot install `@neon/config` and `@neon/env` because the project's package manager (such as pnpm or bun) is not on PATH, the output now says so, and says to add it to PATH or install it, for example with `npm install -g pnpm`.
- 76d4ea4: `neon init` no longer fails at the skills step on Node.js older than 22.20 when it picks the agent setup itself, as `neon init -y` does. It skips skills, finishes the plugin, MCP, link, and `neon.ts` steps, and lists the `neon skills` command to run after you upgrade Node.js. `--skill` and MCP flags still fail on an older Node.js.
- a05c727: `neon init -y` now fails at the link step and says why when your stored credential can't be read, such as a locked OS keyring item or a damaged `credentials.json` or `profiles.json`, as other commands do. Before, it treated you as signed out: it skipped the link and exited 0, or, from a coding agent, reported a failed browser sign-in. Without `--mcp-auth`, init's MCP step still configures OAuth in that case.
- 98da924: Without Git, `neon init` now says which plugin and skills retries need Git and prints a `neon mcp --oauth` command that sets up the Neon MCP server for the plugin's agents without it. `neon skills` and `neon skills update` print one sentence naming Git instead of the skills CLI's clone error.
- 1be541c: `neon mcp --project --agent codex` (and `neon init` / `neon bootstrap` with project-level MCP for Codex) now warns when Codex does not trust the project yet. Codex skips a project's `.codex/config.toml` until you trust the folder, so the Neon server stayed missing even though the CLI reported it as installed.
- f2c5170: `neon projects list` and `neon projects create` no longer open the organization picker without a terminal. With one organization they use it; with several they fail with an error that lists the IDs to pass with `--org-id`.
- d159b62: Errors sent with telemetry now replace profile names, the ones you pass with `--profile`, `NEON_PROFILE`, or `neon profile create|rotate-key|remove` and the ones listed in `profiles.json`, with `<redacted profile>`. The terminal still prints them.
- aa40ad3: Retry installing `@neon/config` and `@neon/env` once in `neon init` and `neon config init` when the package manager fails with a transient network error (`ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, or `ERR_SOCKET_TIMEOUT`).
- 40f7afc: `neon skills`, `neon skills update`, and the skills step of `neon init` and `neon bootstrap` now work in shells that set `core.fsmonitor` through `GIT_CONFIG_*` environment variables, as GitHub Copilot CLI does, instead of failing because the skills CLI refused to clone.
- f53bbfd: `neon skills`, `neon init`, and `neon bootstrap` now update a skill's shared copy in `.agents/skills` when installing for one agent, and keep that agent's link to it. Before, they replaced the link with a standalone copy in the agent's own folder (such as `.claude/skills`) and left the shared copy outdated.
- 7f673d2: Wait for the `create_branch` operation to finish before returning a newly created branch in `neon checkout --create`, interactive `neon link` branch creation, and `@neon/config`'s `createBranch`. Previously, reading the new branch's Object Storage buckets immediately after creation could race with branch cloning and return an empty list, causing `neon checkout --create` to strip existing `AWS_*` variables from `.env.local`.
- Updated dependencies [7596337]
- Updated dependencies [7f673d2]
  - @neon/sdk@7.23.1
  - @neon/config@1.14.20
  - @neon/config-runtime@1.14.11

## 9.15.4

### Patch Changes

- 8c89f15: The embedded psql (used when no native `psql` is on `PATH`, or with `NEONCTL_PSQL_FALLBACK=1`) connects again to endpoints whose TLS certificate is signed with ECDSA SHA-384, such as Let's Encrypt's current ECDSA certificates. It failed with `insecure connection: secure channel data mismatch` because it always hashed the certificate with SHA-256 for SCRAM channel binding.
- e05a45a: API calls now send the API key only in the `Authorization: Bearer` header. Before, each generated API operation also sent it in `zenith` and `keycloak_token` cookies, and an `apiKey` function ran three times per request instead of once.
- Updated dependencies [e05a45a]
- Updated dependencies [a494710]
- Updated dependencies [4b3e668]
- Updated dependencies [9149ca9]
- Updated dependencies [c3f03ac]
  - @neon/sdk@7.23.0
  - @neon/config@1.14.19
  - @neon/config-runtime@1.14.10

## 9.15.3

### Patch Changes

- 7ce9546: `neon claim create` now prints the `neon claim accept <project-id>` command that gets the claim URL.
- d78d3a8: `neon login` no longer crashes with `spawn xdg-open ENOENT` (or `spawn open ENOENT`) when no browser launcher is on PATH, such as the standalone binary on a headless Linux host. It prints a warning with the sign-in URL and keeps waiting; the URL finishes sign-in from a browser on that machine or through a port forwarded to it.
- da68ca8: `neon init` no longer installs Neon skills and MCP, or writes an API key, for a detected GitHub Copilot CLI or Grok Build whose `copilot` or `grok` command is not on PATH. It skips the agent with a warning, and interactive pickers list it unchecked; pass `--agent github-copilot-cli` or `--agent grok-build` to set it up anyway.

## 9.15.2

### Patch Changes

- 553e34e: When a mutation's wait for its operations times out, the error now names the project, branch, and compute, lists the operations still running, and says to wait for them to finish and check the current state before retrying.
- Updated dependencies [e3645e3]
- Updated dependencies [553e34e]
  - @neon/sdk@7.22.0
  - @neon/config@1.14.18
  - @neon/config-runtime@1.14.9

## 9.15.1

### Patch Changes

- Updated dependencies
- Updated dependencies [30ea75e]
- Updated dependencies [7223bc9]
  - @neon/realtime@0.2.3

## 9.15.0

### Minor Changes

- 34be361: `neon functions new` declares a template's env as `{ value: process.env.X, required }` in `neon.ts`, using the `required` a registry template sets (default `true`). A project with an installed `@neon/config` older than 1.13.0 keeps getting `process.env.X!`, with a warning to upgrade.

## 9.14.0

### Minor Changes

- 749f1fb: `neon ask "<question>"` takes the question as a positional, and `neon docs` and `neon docs search` accept `--query "<terms>"`. `neon ask --prompt` and `neon docs "<terms>"` keep working; passing the positional and the flag together is an error.
- 209e8b4: `neon init -y` now signs you in with the browser when a coding agent runs it on your machine and no credential is found, so setup no longer needs a separate `neon login`. Sign-in prompts and "not signed in" errors now say how to authenticate in your environment: a terminal, a coding agent, an SSH session, or CI.
- fa0b247: `neon functions new` reads the `neon.ts` a template ships next to each function (`functions/<operation>.neon.ts`) and merges what the selected functions need into your `neon.ts`: services such as `aiGateway`, buckets, and Function Triggers bound to the scaffolded function. Services are only turned on, and a bucket or trigger your `neon.ts` already declares is kept.

## 9.13.0

### Minor Changes

- 3d6015a: `neon logs query` and `neon logs field-values` accept `--source ai_gateway` for AI Gateway log records.

### Patch Changes

- Updated dependencies [3d6015a]
  - @neon/sdk@7.21.0
  - @neon/config@1.14.17
  - @neon/config-runtime@1.14.8

## 9.12.4

### Patch Changes

- df2919e: `neon env pull` now updates every assignment of a variable your `.env` file sets more than once, so the last one no longer keeps a stale value, and it leaves multi-line quoted values intact. `neon dev`, `neon env pull`, and `--env` now read Windows (CRLF) line endings, multi-line values in double, single, or backtick quotes, and `\n` and `\r` escapes inside double quotes the way dotenv does. Pulled values with line breaks are written as `\n` escapes that read back unchanged.

## 9.12.3

### Patch Changes

- 43d9513: `neon deploy`, `neon config apply`, and `pushConfig` no longer report a Realtime conflict on every run when `neon.ts` sets `allowedOrigins: ["*"]`. Neon stores `["*"]` as an empty list, and both allow every origin, so the two now count as the same setting.
- Updated dependencies [43d9513]
  - @neon/config@1.14.16
  - @neon/config-runtime@1.14.7

## 9.12.2

### Patch Changes

- 486c4ab: A coding agent's shell that has a terminal, such as the `!` shell of OpenCode, Kilo, Gemini CLI, Qwen Code, or Copilot CLI, now signs you in again in the browser when the stored session has expired, instead of exiting 1 with `Not signed in: profile "DEFAULT" holds a session that has expired`. Shells with no terminal still exit 1 with the `neon login` and API key options, and CI with the `NEON_API_KEY` option.
- ec0db85: `neon link` and `neon init` now explain a `--project-id` the CLI cannot see by naming the credential in use (a profile's sign-in, a profile's API key, `NEON_API_KEY`, or `--api-key`) and the command that switches to one with access, instead of only suggesting the ID is wrong. SSO authorization errors on link's project and organization checks now reach the CLI's SSO recovery.
- Updated dependencies [6cc611d]
  - @neon/sdk@7.20.0
  - @neon/config@1.14.15
  - @neon/config-runtime@1.14.6

## 9.12.1

### Patch Changes

- e28e33d: When a stored sign-in can no longer be refreshed, commands run in a terminal sign you in again in the browser and then finish, instead of failing with `invalid_grant`. Coding agents and shells with no terminal get `Not signed in: profile "DEFAULT" holds a session that has expired` with the `neon login` and API key options, and CI gets `Cannot run interactive auth in CI` with the `NEON_API_KEY` option; both exit 1. `neon me` reports the expired session as signed out.

## 9.12.0

### Minor Changes

- 3eac1d5: Commands that take `--project-id` now read the `NEON_PROJECT_ID` environment variable when neither the flag nor the closest `.neon` names a project and no organization is given with `--org-id` or `.neon`. A linked directory keeps its project; pass `--project-id` to target another one.

## 9.11.4

### Patch Changes

- 3e38c65: `neon login`, and any command that starts a browser sign-in, no longer crashes when the browser requests the sign-in callback more than once. A rejected or denied sign-in now exits 1 with the OAuth error.
- 9450947: `neon init` treats a stored sign-in that has expired and can no longer be refreshed as signed out. `neon init -y` with `--org-id`, `--project-id`, and `--branch` now writes the link offline and `neon.ts`, then names `neon login` as the next step. Previously it failed at the link step without writing the link or `neon.ts`.
- fedb0ce: `neon link` run inside an app that has its own `package.json` and `neon.ts`, under an already-linked folder, now links the app in its own `.neon` and pulls env vars into it instead of relinking the folder. Other commands run there keep using the folder's `.neon` and print a warning until the app is linked.
- bdf52f4: `neon link`, `neon checkout`, `neon env pull`, and `neon claim create` now write a Nuxt app's Neon variables to `.env`, the file Nuxt loads by default, when the project has neither `.env` nor `.env.local`.
- de832d2: `neon orgs spending-limit` and the SDK's `organizations.spendingLimit` now describe the amount as a spending notification threshold: Neon emails organization admins at 80% and 100% and keeps computes running. Command, method, and field names are unchanged.
- Updated dependencies [de832d2]
  - @neon/sdk@7.19.1
  - @neon/config@1.14.14
  - @neon/config-runtime@1.14.5

## 9.11.3

### Patch Changes

- 1d50e46: `neon profile create` and `neon profile remove` print one line about the API key they revoke. A key that was already revoked is reported as already invalid instead of "may still be live", and a failed revoke warns once, with the reason.

## 9.11.2

### Patch Changes

- eb66279: `neon env pull` and the pull in `link` / `checkout` now remove `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_ENDPOINT_URL_S3` when they hold another branch's Neon Object Storage credentials and the pulled branch lists no buckets, and print a warning that names the bucket list's response. Previously they stayed in the file and pointed the app at the other branch's buckets. `pullConfig` reports a failed bucket read it treats as "no buckets" as `bucketsUnavailable`, and the error `previewUnavailableError` returns keeps the Neon API message on `details.neonMessage`.
- Updated dependencies [eb66279]
  - @neon/config-runtime@1.14.4
  - @neon/config@1.14.13

## 9.11.1

### Patch Changes

- Updated dependencies [6c4c05a]
  - @neon/sdk@7.19.0
  - @neon/config@1.14.12
  - @neon/config-runtime@1.14.3

## 9.11.0

### Minor Changes

- 8e50f04: Project-scoped API keys now work wherever the CLI used to list projects. `neon me` shows the project the key is limited to (`project_id` in JSON), `neon projects list` lists that project, and `neon link -y`, `neon init -y`, and commands run outside a linked directory use it. `neon link -y` or `neon init -y` with `--project-name` now says the key cannot create projects, instead of reporting the organization as not found.

### Patch Changes

- 889964f: `neon inspect db vacuum-stats` applies the Postgres 18 `autovacuum_vacuum_max_threshold` cap, so `expect_autovacuum` no longer reads `no` on Postgres 18 and 19 for large tables that autovacuum is about to process. `neon inspect db subscriptions` adds a `kind` column (`table` or `sequence`), because Postgres 19 subscriptions also sync sequences. For a sequence, `lsn` is the publisher sequence's page LSN, not replication progress. On Postgres 14 through 17, `vacuum-stats` output is unchanged and `subscriptions` only gains the `kind` column.
- c8b689f: `neon skills`, `neon plugins`, and the agent setup in `neon init` now work when the CLI is started with `npx --package=neon …` or `npm exec -c '…'`, instead of failing because the nested `npx` call inherited the parent command's package or command.
- Updated dependencies [8e50f04]
- Updated dependencies [cae02f7]
  - @neon/sdk@7.18.0
  - @neon/config@1.14.11
  - @neon/config-runtime@1.14.2

## 9.10.3

### Patch Changes

- 34b8bed: When the CLI cannot start a browser sign-in (no terminal, CI, or `neon init -y` without a credential), its next steps and `neon login --help` now link https://console.neon.tech/app/settings/api-keys, where you can create an API key from any browser.
- 9ca32e2: `neon deploy` and `neon config apply` now warn when `neon.ts` declares Neon Auth but the Next.js app next to it doesn't depend on a Neon Auth SDK such as `@neon/auth`. The warning lists the steps that wire Auth into the app and ends with checking that `GET /api/auth/get-session` returns JSON.
- 9329f5b: When a mutation waits for its operations and one ends `failed`, `error`, or `cancelled`, the error now names the project the operation ran on, plus its branch and compute when it has them. It also says the change may be partly applied, and says to wait for the project's other operations to finish and check the current state before retrying.
- Updated dependencies [9329f5b]
  - @neon/sdk@7.17.1
  - @neon/config@1.14.10
  - @neon/config-runtime@1.14.1

## 9.10.2

### Patch Changes

- 8c094a6: `neon config plan` and `neon deploy` list the env keys each function deploy sets and unsets under its `function <slug>` line, so a declared variable that `neon.ts` read as unset is visible before it is removed. `pushConfig` reports the same key names as `envSet` and `envUnset` in the `details` of each `function:<slug>` change.
- f6e7260: `neon skills status` now says which GitHub host it could not read when a request times out or the connection fails, instead of printing a bare abort message or "Could not reach the Neon API".
- Updated dependencies [8c094a6]
  - @neon/config-runtime@1.14.0

## 9.10.1

### Patch Changes

- Updated dependencies [489e3be]
  - @neon/sdk@7.17.0
  - @neon/config@1.14.9
  - @neon/config-runtime@1.13.1

## 9.10.0

### Minor Changes

- 438d8c2: `neon deploy`, `neon checkout`, `neon config apply`, and `apply()` now wait for every function deployment they submit to finish building before reporting success, and fail with the platform's reason when a build fails. Previously they returned while the build was still running, so the printed function URL answered 404 until it finished. `neon deploy --no-wait` (and `waitForFunctionBuilds: false` on `apply()`) keeps the previous behavior.
- 6b3b105: `neon env pull --role-name <role>` connects `DATABASE_URL` and `DATABASE_URL_UNPOOLED` as `<role>`. Use it on a branch with several roles and no `neondb_owner`, where the role can't be picked automatically; the error on those branches now names the flag.
- b0e5d16: Add `neon neon-auth config logs-export get|enable|disable` to turn on export of Neon Auth events to Neon logs (beta). `get` reports whether export is on, or that the project can't use it yet (`{"available": false}` with `-o json|yaml`): during the beta it requires Managed Better Auth in a supported region. Enabling or disabling on a branch that isn't on Better Auth says so. Read the exported events with `neon logs query --source neon_auth`. A query covers at most the last 7 days.

### Patch Changes

- 539c12d: `neon logs query` accepts `--source functions` (normalized to the API value `function`) and `--search` as an alias of `--body-contains`, matching the forms agents try first.
- 647399f: `neon env pull`, `neon link`, and `neon checkout` now write the branch's `DATABASE_URL` and other available variables when `neon.ts` declares a bucket or service the branch does not have yet, and name what `neon deploy` still has to provision. Previously the pull failed, and `link` / `checkout` left the previous branch's values in `.env.local`. Undeployed triggers no longer block `neon env pull` or `neon dev`.
- Updated dependencies [438d8c2]
  - @neon/config-runtime@1.13.0
  - @neon/config@1.14.8

## 9.9.10

### Patch Changes

- Updated dependencies [13adb7a]
- Updated dependencies [2596459]
  - @neon/realtime@0.2.2

## 9.9.9

### Patch Changes

- 5635524: `neon bootstrap --install` now installs dependencies when run without a terminal, such as from a coding agent or CI, instead of skipping the install. A failed install exits with an error. Without `--install` or `--default`, a non-interactive run still only scaffolds.
- e8f08d5: When npm cannot add `@neon/config` and `@neon/env` because the project already has a peer dependency conflict (`ERESOLVE`), `neon init`, `neon config init`, and `neon config add` now print `npm install --force @neon/config @neon/env` as the retry, with a line saying why, instead of repeating the command that failed.
- 6a8aa3a: `neon init` and `neon config init` with `--services object-storage` now scaffold a bucket named `uploads`, the name Neon's Object Storage guides use, instead of `assets`. Existing `neon.ts` files are not touched.

## 9.9.8

### Patch Changes

- Updated dependencies [6222fd0]
  - @neon/sdk@7.16.0
  - @neon/config@1.14.7
  - @neon/config-runtime@1.12.10

## 9.9.7

### Patch Changes

- 3b2c879: Errors for a rejected flag value (such as `--services`, `--category`, `--agent`, `--skill`, `api -H`, or `--output`) now show `<redacted invalid value>` instead of what you typed, so a secret pasted into the wrong flag is not sent with error telemetry. They still list the valid values, and most suggest the closest one.

## 9.9.6

### Patch Changes

- 6e8d190: `neon checkout <name> --create` now prints a `WARNING:` line when the branch already exists and is checked out unchanged instead of created; the exit code stays 0. `--help` for `--create` names the parent a new branch starts from: the `parent` in `neon.ts`, else the project's default branch.
- 2b82b4d: `neon plugins` and the plugin step of `neon init` and `neon bootstrap` now stop with one error that names git when `git` is missing or does not run, instead of failing every agent with an error such as "Repository not found".

## 9.9.5

### Patch Changes

- 42480cf: `neon link` and `neon checkout` no longer overwrite `AWS_*` keys in your env file that belong to another storage provider, and keep an AI Gateway token you pulled with `neon env pull` instead of removing it. `neon init --services` now pulls the declared services the branch already has, such as Neon Auth, instead of only Postgres.

## 9.9.4

### Patch Changes

- 211c986: `--services` / `--service`, `env pull --env`, and `mcp --category` accept an unquoted comma list from PowerShell, such as `neon init --services postgres,auth`. npm's PowerShell shim passed it to the CLI as one space-separated value, which the CLI rejected as unknown.

## 9.9.3

### Patch Changes

- d1fad22: `neon me` in a directory linked by `neon claim create` now prints the Claimable project it authenticates as (`-o json`: `{"auth_method": "claimable", "project_id": …, "project_expires_at": …}`). It used to exit 1 with `No route exists at this path.`
- 25f3611: Project commands run outside a linked directory with a project-scoped API key now say that no project is linked and suggest running from the linked directory or passing `--project-id`. They previously printed only the API's "not allowed to perform actions outside the project this key is scoped to" error.

## 9.9.2

### Patch Changes

- 22dbd41: When the CLI has no usable credential, `neon me` and other commands now list the ways to authenticate: sign in with `neon login`, save an API key you already have with `echo "$KEY" | neon profile create <profile> --api-key -`, or create a temporary project with `neon claim create`. `neon init -y` and a rejected profile key point at the same command. A rejected `NEON_API_KEY` now says that it overrides a saved sign-in.

## 9.9.1

### Patch Changes

- 6568f37: Deploying a Function from `neon.ts` now sets the display name declared in `functions.<slug>.name`, and resets a name changed elsewhere back to it. Before, the deployed Function kept its slug as its name. A name made only of whitespace is now rejected when `neon.ts` loads, since the Functions API refuses it.
- 9b9a539: `database.inspect` `outliers` and `calls`, `queries.listSlow`, and `neon inspect db outliers` and `calls` leave out the statements Neon runs on its own (compute setup as `cloud_admin`, and the session reset after each HTTP query) and the diagnostics' own SQL, so the rankings and the `prop_exec_time` shares cover your workload.
- Updated dependencies [3471479]
- Updated dependencies [8aa3363]
- Updated dependencies [bf0da21]
- Updated dependencies [6568f37]
  - @neon/sdk@7.15.0
  - @neon/config@1.14.6
  - @neon/config-runtime@1.12.9

## 9.9.0

### Minor Changes

- b71be7c: Named profiles now remember the `--api-host` and `--oauth-host` they were created or signed in with, so `neon --profile staging <command>` reaches that environment without setting `NEON_API_HOST` on every command. `neon profile list` shows the recorded host.

## 9.8.0

### Minor Changes

- 402ab97: `neon init` now writes `neon.ts` from the branch's current services when it links an existing project, as `neon config init --from-branch` does, so `neon env pull` returns those services' variables (Neon Auth, Data API, Object Storage, Realtime). New projects still get the starter policy, `--services` still picks the services, and `--no-config` still skips `neon.ts`.

### Patch Changes

- eba4c88: `neon init`, `neon config init`, and `neon functions new` no longer fail with `spawn ENOENT` in a project that has lockfiles from several package managers, such as `bun.lockb` next to `package-lock.json`, when one of those package managers is not installed. They now install with one that is on PATH, unless `package.json` pins one with `packageManager`, or the project is a pnpm workspace or was installed by pnpm.
- 9b241ad: `neon credentials reveal` now prints the credential's `branch_id`, `name`, and `scopes` next to its secrets, as `create` and `rotate` do. When the branch you pass does not list the credential, it prints the secrets without that metadata and warns.
- 23aa7d2: `neon data-api create --help` now says `--add-default-grants` also covers tables the database owner creates later.
- d0d33f9: The router `index.ts` that `neon functions new` writes now names its default export (`export default handler;`), so Next.js's ESLint config no longer warns on it with `import/no-anonymous-default-export`.
- 5692070: `list_incidents` and `neon incidents --help` now say that `updated_at` is when neonstatus.com last updated the overall status, not when the call fetched the page.
- Updated dependencies [2fe06c0]
  - @neon/sdk@7.14.3
  - @neon/config@1.14.5
  - @neon/config-runtime@1.12.8

## 9.7.2

### Patch Changes

- c76c71d: `neon init` now reports "Neon setup complete." when the only service beyond Postgres in the new `neon.ts` is the AI Gateway, since init already pulls its credential and `neon deploy` has nothing left to apply.
- 59a8bc7: `neon init --help` now says that `--mcp-auth api-key` fails with an organization or project-scoped key, and that omitting the flag falls back to OAuth.
- 4ab89b2: Browser sign-in (`neon login`, and the sign-in other commands start when no credential is found) now waits up to 10 minutes for the browser to finish, up from 60 seconds, and says so in the waiting message and in `neon login --help`.
- 23e34f9: `neon me` now works with an organization API key: it shows the key's organization and exits 0, where it used to fail with `not allowed for organization API keys`.

## 9.7.1

### Patch Changes

- 87b3e1c: `neon skills --skill <name>` without a terminal now falls back to the coding agent running it when no other agent is detected, as `neon skills -y` already did, instead of exiting with "No coding agents detected".

## 9.7.0

### Minor Changes

- dfc9ebe: `neon realtime enable` now waits up to a minute until Realtime is enabled on the branch, prints `Realtime is enabled on branch <id>.`, and exits 1 if the wait times out. Pass `--no-wait` for the previous behavior, which returns right after the request with `Realtime enable requested for branch <id>.`. `neon status` shows Realtime and its allowed origins, and `neon config init --from-branch` declares Realtime in the seeded `neon.ts`.

### Patch Changes

- Updated dependencies [dfc9ebe]
- Updated dependencies [dfc9ebe]
  - @neon/config-runtime@1.12.7
  - @neon/sdk@7.14.2
  - @neon/config@1.14.4

## 9.6.3

### Patch Changes

- 97c4ce8: `neon claim delete` now removes the `.neon` file that linked the directory to the project, instead of leaving an empty `{}` file behind.
- 743d625: `neon docs "<query>"` now searches neon.com the same way as `neon docs search "<query>"`, instead of failing with `Unknown command`.

## 9.6.2

### Patch Changes

- ed49e34: With no terminal attached, as in a coding agent's shell or a script, a command that finds no usable credential now exits with an error naming `neon login` and the API key options instead of waiting 60 seconds for a browser sign-in. `neon login` still starts the browser sign-in there.

## 9.6.1

### Patch Changes

- Updated dependencies [804880e]
  - @neon/sdk@7.14.1
  - @neon/config@1.14.3
  - @neon/config-runtime@1.12.6

## 9.6.0

### Minor Changes

- 3f196cb: `neon logs query` and `neon logs field-values` accept `--source neon_auth`. `neon logs query` no longer fails a whole page with "Neon returned an invalid logs query response" when a record's `source` is one this release does not list; it prints the record.

### Patch Changes

- Updated dependencies [3f196cb]
  - @neon/sdk@7.14.0
  - @neon/config@1.14.2
  - @neon/config-runtime@1.12.5

## 9.5.2

### Patch Changes

- 3633f7f: `neon skills status` and the daily outdated-skills warning no longer report freshly installed skills as outdated. skills 1.8 writes `skills-lock.json` version 2 with a new content hash, and the check now recognizes it alongside the older one, so it agrees with `neon skills update`.

  `neon init`, `neon config init`, and `neon functions new` now install `@neon/config`, `@neon/env`, and template dependencies at the root of a pnpm workspace (with `-w`) or a Yarn Classic workspace (with `-W`), instead of failing with `ERR_PNPM_ADDING_TO_ROOT`. The printed retry command includes the flag too.

  When `npx` is not on PATH, `neon plugins`, `neon skills`, and `neon init` say that npm is missing and name the command that installs it (for example `pnpm add -g npm`), instead of asking you to install Node.js.

## 9.5.1

### Patch Changes

- 7fff6d5: Project-scoped commands run without `--project-id` (and without a project in `.neon`) no longer pick a project from the API key's default organization when you belong to several organizations. They now fail and ask for `--project-id` or `--org-id`, so commands like `neon roles create` can't act on a project you didn't mean.
- Updated dependencies [1c31581]
  - @neon/sdk@7.13.1
  - @neon/config@1.14.1
  - @neon/config-runtime@1.12.4

## 9.5.0

### Minor Changes

- d1d77fa: Add `discord` to `neon neon-auth oauth-provider`. Discord requires custom OAuth application credentials; the CLI accepts its client ID and client secret, rejects shared credentials with a hint naming those flags, and prints its callback URL.

## 9.4.0

### Minor Changes

- 5e5b856: `neon functions new` and `neon functions templates list` now also read the new `neondatabase/registry` repo, listed ahead of `neondatabase/examples`, with templates present in both shown once. Until `neondatabase/registry` has an index, the CLI keeps using `neondatabase/examples` alone; if it has one that fails to load, the CLI warns and lists the examples templates.

  A `neondatabase/registry` entry can load its template files from a public GitHub repo via `source.github` (`owner`, `repo`, optional `ref` — a branch such as `release/v1`, a tag, or a commit, defaulting to `HEAD` so it follows the repo's default branch — and optional `dir`), so a partner owns the template tree while Neon keeps the index. Entries in `neondatabase/examples` cannot set `source`, so CLIs that predate it never list a template they cannot load. An entry whose `source` this CLI version does not understand still lists, and asks you to update the CLI when picked.

  `neondatabase/registry` templates are read from one archive of the repo, so every file of a template comes from the same commit even right after a push, and fall back to reading files one by one when the archive cannot be downloaded (`DEBUG=1` shows why). `neondatabase/examples` templates are read file by file. Template files are fetched a few at a time in parallel, and a redirected or timed-out read now says so instead of reporting a connection problem.

  `GITHUB_TOKEN` / `GH_TOKEN` is now sent only to GitHub's own hosts: `neon bootstrap` and `neon skills status` no longer send it to neon.com or an override URL, and `source.github` reads never send it.

### Patch Changes

- 9562fa7: Add `--debug` to `neon realtime subscribe`. It requests full database error details from Realtime and shows the SQLSTATE beside the message, so a rejected or failing live query names its cause. Details can include schema object names and row values; use the flag with your own database.

## 9.3.2

### Patch Changes

- 7aac645: `neon deploy` no longer re-enables a trigger disabled with `neon triggers disable`, or turns on triggers a child branch inherits disabled, when `neon.ts` omits `enabled`. Set `enabled: true` or `enabled: false` to have every apply enforce that state. `neon config plan` and `neon deploy` now list each trigger field they change, for example `cron  0 3 * * * → */30 * * * *`. `ResolvedFunctionTrigger.enabled` is `undefined` when `neon.ts` omits it.
- 76d4d0b: Branch-scoped commands now target the branch pinned in `.neon` when they take a `--name` or an id. Before, `neon databases create --name app` in a directory linked to `dev` created the database on the default branch, and `neon triggers get <trigger-id>` failed with `Branch <trigger-id> not found`. Pass `--branch` to target another branch.
- Updated dependencies [7aac645]
  - @neon/config@1.14.0
  - @neon/config-runtime@1.12.3

## 9.3.1

### Patch Changes

- Updated dependencies [bc669f5]
  - @neon/sdk@7.13.0
  - @neon/config@1.13.2
  - @neon/config-runtime@1.12.2

## 9.3.0

### Minor Changes

- 3046aec: Add Neon incident reporting from neonstatus.com: `listNeonIncidents()` and `neon.incidents.list()` in `@neon/sdk` (also on the `@neon/effect` client), the `list_incidents` tool (`incidents.list`) in `@neon/tools`, and the `neon incidents` command. None of them need a Neon credential.

### Patch Changes

- Updated dependencies [3046aec]
  - @neon/sdk@7.12.0
  - @neon/config@1.13.1
  - @neon/config-runtime@1.12.1

## 9.2.1

### Patch Changes

- Updated dependencies [f7f9c91]
- Updated dependencies [b4aad99]
- Updated dependencies [19590ae]
- Updated dependencies [d05fdbd]
- Updated dependencies [c628765]
- Updated dependencies [c0ad38d]
- Updated dependencies [71a7fdb]
  - @neon/realtime@0.2.1

## 9.2.0

### Minor Changes

- aba0b8d: A Function `env` value in `neon.ts` can be a declaration instead of a string: `{ value: process.env.X, required: true }`, with `required: false` or `required: "default-branch"` for a value that may be unset, and `onUndefined: "skip"` to keep the deployed value instead of removing it. A declaration's value is checked only when `neon deploy`, `neon dev`, or `parseEnv` needs it, so importing `neon.ts` (from app code or another Function) no longer fails on a secret it does not hold.

### Patch Changes

- Updated dependencies [aba0b8d]
  - @neon/config@1.13.0
  - @neon/config-runtime@1.12.0

## 9.1.0

### Minor Changes

- 735200c: Add `neon logs loki` to run LogQL queries and discover labels through the branch's Loki-compatible read API. Bound queries with `--since`, `--start`, `--end`, `--limit`, and `--direction`, and pick `labels` or `label/<name>/values` with `--endpoint`. JSON/YAML output preserves Loki's envelope, nanosecond timestamps, and warnings.

### Patch Changes

- Updated dependencies [53516b8]
  - @neon/sdk@7.11.0
  - @neon/config@1.12.1
  - @neon/config-runtime@1.11.9

## 9.0.0

### Major Changes

- c736518: **Breaking:** `neon env pull` writes `NEON_BRANCH_ID` and `NEON_FUNCTION_HOST_SUFFIX`, the variables `functionBaseUrl(slug)` from `@neon/env` 2 reads and the Functions runtime injects, instead of one `NEON_FUNCTION_<SLUG>_BASE_URL` per function. An unscoped or `-s functions` pull removes the old lines, `-e NEON_FUNCTION_<SLUG>_BASE_URL` fails with a pointer to `functionBaseUrl`, and `neon dev` sets `NEON_DEV_FUNCTION_PORTS` instead of per-function localhost URLs. Apps reading `env.functions` from `@neon/env` 1.x need `@neon/env` 2 and `functionBaseUrl("<slug>")`.

### Patch Changes

- Updated dependencies [c736518]
  - @neon/config@1.12.0
  - @neon/config-runtime@1.11.8

## 8.23.4

### Patch Changes

- 9504b81: `neon config apply`, `neon deploy`, and `neon checkout` no longer refuse a `neon.ts` that enables the AI Gateway on the Free plan; the gateway credentials are pulled like every other service. When the account can't serve any model yet, `neon env pull` warns with the gateway's reason and the Console page that fixes it, such as buying AI Gateway credits.

## 8.23.3

### Patch Changes

- 8d539df: `neon init` says why the Neon dependency install failed, such as `Could not install the Neon dependencies with npm (ERESOLVE).`, when the CLI runs without a terminal, as it does under a coding agent.

## 8.23.2

### Patch Changes

- 45cab08: `neon plugins` and `neon init` install the Neon plugin again. The plugin always installs user-level through a pinned plugins CLI, so VS Code, GitHub Copilot CLI, Grok Build, and Kimi Code no longer need `--global`. `--global` is removed from `--help`, still accepted, and does the same as the default. `neon plugins -y` falls back to installed apps when it finds no project folder or host agent.

## 8.23.1

### Patch Changes

- Updated dependencies [a564258]
  - @neon/sdk@7.10.0
  - @neon/config@1.11.3
  - @neon/config-runtime@1.11.7

## 8.23.0

### Minor Changes

- 322e157: Add `neon orgs get`, `neon orgs members list|get|update|remove`, `neon orgs invitations list|create`, and `neon orgs spending-limit get|set|delete`. Each takes `--org-id` and falls back to the linked organization, then to your only one. `spending-limit set` takes US dollars.

### Patch Changes

- Updated dependencies [30e938a]
  - @neon/sdk@7.9.0
  - @neon/config@1.11.2
  - @neon/config-runtime@1.11.6

## 8.22.0

### Minor Changes

- 4f08d0c: Add `neon roles get <role>` and `neon roles reset-password <role>`. `reset-password` prints the new password and waits until the compute applies it unless you pass `--no-wait`.

## 8.21.1

### Patch Changes

- 9288206: A path parameter of `.` or `..` now fails with a `NeonClientError` before any request is sent, including direct calls such as `client.get({ url, path })` on a client from `createClient`. Previously the URL resolved it as a dot segment, so the request could reach a different API route, such as `branchId: ".."` listing every compute in the project. The CLI applies the same check to the bucket, object, custom domain, Functions, and claimable project paths it builds itself.
- Updated dependencies [9288206]
  - @neon/sdk@7.8.2
  - @neon/config@1.11.1
  - @neon/config-runtime@1.11.5

## 8.21.0

### Minor Changes

- f4359f2: Add `neon operations get <id>`, which prints one operation's action, status, error, failure count, retry time, and duration.
- 37992e6: Add `neon postgres` (aliases `pg` and `lakebase`) with `computes`, `databases`, `roles`, `connection-string`, and `psql`. `neon postgres computes` lists, gets, updates, starts, suspends, restarts, and deletes computes, and waits for each change to be applied unless you pass `--no-wait`. The top-level `roles`, `databases`, `connection-string`, and `psql` commands are unchanged.

## 8.20.1

### Patch Changes

- Updated dependencies [27f8fd0]
- Updated dependencies [83d1b99]
- Updated dependencies [4a020a0]
- Updated dependencies [35b7679]
  - @neon/realtime@0.2.0

## 8.20.0

### Minor Changes

- 3833f9f: `neon bootstrap` can deploy the template once it is installed and linked. In a terminal, it asks "Deploy this project to Neon now?" when every env var the template's `neon.ts` reads is set; otherwise the done summary names the vars to set before `neon deploy --env .env.local`. `--deploy` deploys without asking.

### Patch Changes

- Updated dependencies [3833f9f]
  - @neon/config@1.11.0
  - @neon/config-runtime@1.11.4

## 8.19.0

### Minor Changes

- f01cc55: `neon neon-auth config email-password update --revoke-sessions-on-password-reset` revokes all of a user's sessions when their password is reset, and `email-password get` and `update` show the setting.

### Patch Changes

- 27f8fd0: Handle row moves in `neon realtime subscribe` without reporting deletions or
  misclassifying later updates. Show moves and their counts separately in the
  terminal log, and include each move's destination in raw table output.
- Updated dependencies [891072b]
  - @neon/sdk@7.8.1
  - @neon/config@1.10.3
  - @neon/config-runtime@1.11.3

## 8.18.1

### Patch Changes

- Updated dependencies [9807763]
  - @neon/config@1.10.2
  - @neon/config-runtime@1.11.2

## 8.18.0

### Minor Changes

- f4b216f: Create read-only and read-write Postgres roles. `neon.postgres.roles.create` and the `postgres.roles.create` tool take `access: "read_only" | "read_write"` with an optional `databaseName` and `schemas`, and `neon roles create` takes `--access`, `--database`, and `--schema`. Without `access`, roles are still created by the Neon API and join `neon_superuser`, as before.

### Patch Changes

- Updated dependencies [f4b216f]
  - @neon/sdk@7.8.0
  - @neon/config@1.10.1
  - @neon/config-runtime@1.11.1

## 8.17.1

### Patch Changes

- c106bef: The standalone `neon` binaries attached to GitHub releases now run on Node.js 22.23.4, which fixes CVE-2026-111497, an out-of-bounds write in the bundled Brotli decoder. The npm package runs on your own Node.js and is unchanged.

## 8.17.0

### Minor Changes

- 4c038fa: `neon claim create --project-name <name>` and `neon init --claimable --project-name <name>` name the claimable project. The project keeps that name after it is claimed.

## 8.16.1

### Patch Changes

- 3e4b737: Stop listing the retired `neon-postgres-branches` and `neon-postgres-egress-optimizer` skill IDs now that their workflows are included in `neon-postgres`.

## 8.16.0

### Minor Changes

- 753b502: `neon mcp`, `neon skills`, and `neon init` support Factory Droid, fx, Hermes Agent, Junie, Kilo Code, Kimi Code, Kiro CLI, and Pi. `neon plugins` installs the Neon plugin into Kimi Code at user level. fx installs only with `--oauth`. GitHub Copilot CLI project installs now write `.mcp.json`, or `.github/mcp.json` when only that file exists, instead of `.vscode/mcp.json`.

### Patch Changes

- cba16a6: `databases delete` and `roles delete` print a message on stderr when the target is already gone (HTTP 204) instead of printing nothing. Stdout and the exit code are unchanged.

## 8.15.1

### Patch Changes

- b540206: Skip the CLI update and outdated-skills notices when a command sets a nonzero exit code without throwing.
- 309ab5b: `neon functions new` removes the instruction to export template environment variables for `neon dev`, noting instead that `neon dev` loads `.env.local` automatically.
- 538c8e2: `neon plugins` and `neon init` check that GitHub Copilot CLI and Grok Build actually run before installing the Neon plugin through them. A `copilot` that is not the real CLI (such as VS Code's launcher without Copilot CLI installed), a Copilot CLI older than 0.0.400, or a `grok` whose `--version` fails is now skipped with a warning naming the reason, and `neon init` installs Neon skills and MCP for that agent instead. Before, the install failed.

## 8.15.0

### Minor Changes

- 02fa3c4: `neon init --services data-api` and `neon config init --services data-api` now read the linked branch's Data API before writing `neon.ts`. When it verifies an external identity provider (Clerk, Auth0, …), or the API does not report a provider and Neon Auth is off on the branch, the scaffold declares `dataApi: { authProvider: "external", … }` with the wiring the API reports and no longer writes `auth: true` — so the first `neon deploy` stops enabling Neon Auth over a Data API that never used it. A branch whose Data API uses Neon Auth, or no linked project, gets the same file as before. The read uses credentials already on hand and never starts a login; without any, the scaffold keeps the Neon Auth default and prints a warning.

### Patch Changes

- Updated dependencies [02fa3c4]
- Updated dependencies [9b8d302]
  - @neon/config@1.10.0
  - @neon/config-runtime@1.11.0
  - @neon/sdk@7.7.0

## 8.14.0

### Minor Changes

- 87ddfb2: `neon neon-auth oauth-provider add` and `update` now support the `microsoft` and `apple` providers. New flags: `--microsoft-tenant-id`, `--apple-team-id`, `--apple-key-id`, and `--oauth-client-secret-file` to read the client secret (such as the Apple `.p8` private key) from a file. Changing the Apple client secret requires `--apple-key-id`.

### Patch Changes

- 2f01541: `neon neon-auth oauth-provider add` and `update` now name the right flags when Neon rejects a shared OAuth app for `apple` or `microsoft`. `update` for `apple` rejects `--apple-key-id` without a new client secret before sending a request, `--oauth-client-secret-file` strips every trailing line ending, and the `--oauth-client-id` and `--oauth-client-secret` help no longer implies every provider has a shared app.

## 8.13.3

### Patch Changes

- Updated dependencies [207d650]
  - @neon/sdk@7.6.1
  - @neon/config@1.9.6
  - @neon/config-runtime@1.10.5

## 8.13.2

### Patch Changes

- b21fa9c: `neon init` finishes project setup when the Neon plugin, skills, or MCP setup fails for an agent. It still links the project (or writes `.neon` offline from `--org-id`, `--project-id`, and `--branch`) and writes `neon.ts`, then reports the failed agent step with the command to retry and exits 1. Before, the first failed plugin install stopped init before `.neon` and `neon.ts` were written.

  `neon plugins` and `neon init` print the plugins CLI output once when several agents fail with the same error, instead of once per agent.

## 8.13.1

### Patch Changes

- caa9d2c: `neon skills` and `neon skills update` run `npx skills@latest`, so they always use the latest skills CLI instead of an older copy installed globally or cached by npx.
- a0066b8: `neon skills status` and the outdated-skills notice no longer report every Neon skill as outdated when the skills were installed through a Git checkout with `core.autocrlf=true`, the Git for Windows default.

## 8.13.0

### Minor Changes

- 739de60: Add `neon neon-auth config oauth-server get|update` to configure the Neon Auth OAuth 2.1 authorization server (including MCP support, which `--no-mcp` removes), `neon neon-auth config oauth-server resource list|add|remove` to manage its protected resources incrementally, and `neon neon-auth oauth-client list|create|get|update|delete|rotate-secret` to manage its OAuth clients.

### Patch Changes

- Updated dependencies [d7b777c]
  - @neon/sdk@7.6.0
  - @neon/config@1.9.5
  - @neon/config-runtime@1.10.4

## 8.12.2

### Patch Changes

- 27133cc: `neon skills update` reports `none` instead of `updated` when every Neon skill in this directory is already up to date.

## 8.12.1

### Patch Changes

- Command telemetry now reports which Neon agent skills are installed in the user-level skills lock and in this directory's `skills-lock.json`, with each skill's lock hash and whether it is outdated. It is read from local files without a network request; `--no-analytics` turns it off.

## 8.12.0

### Minor Changes

- e5b7475: Add `neon skills status` (`--global` for user-level skills) to show which installed Neon skills are behind their source. Other commands now warn once a day when Neon skills in this directory or at user level are outdated; `NO_UPDATE_NOTIFIER=1` disables the warning.

## 8.11.4

### Patch Changes

- eb65072: The standalone `neon` binaries now embed Node.js 22.23.2 instead of 22.21.1, which picks up the Node.js security fixes from January and June 2026.
- da0467f: On Node.js older than 20.19, `neon` now exits with `neon requires Node.js 20.19 or newer (found <version>).` instead of crashing inside a dependency (`crypto is not defined`, `File is not defined`).

## 8.11.3

### Patch Changes

- Updated dependencies [c745d8e]
- Updated dependencies [d23ace5]
  - @neon/sdk@7.5.0
  - @neon/config@1.9.4
  - @neon/config-runtime@1.10.3

## 8.11.2

### Patch Changes

- 45de1d8: `neon functions new` and `neon functions templates list` validate registry files against the JSON Schemas published at neon.com, instead of a copy in the CLI.

## 8.11.1

### Patch Changes

- bfa8a0e: `neon functions new` now saves a template's dependencies at the exact version the template pins (`-E`), instead of the package manager's default caret range. The printed install command does the same.

## 8.11.0

### Minor Changes

- 93b8226: Add `neon functions new [template]` and `neon functions templates list`. Templates come from the Neon Function Registry (`registry/` in neondatabase/examples): the index is read from neon.com, falling back to GitHub, and template files are read from GitHub. The scaffolded functions are declared in `neon.ts`. Set `NEON_FUNCTION_REGISTRY_DIR` to use a local copy, or `NEON_FUNCTION_REGISTRY_URL` to use another index.

## 8.10.3

### Patch Changes

- 59f8325: `neon docs search` and `neon ask` send their caller headers as `x-caller-*`. The Neon Functions proxy dropped the earlier `x-neon-*` names, so the service never saw the CLI as the caller, and `--no-analytics` did not stop a search from being recorded. `neon ask --no-analytics` now also asks the service to record nothing, including the prompt and answer.

## 8.10.2

### Patch Changes

- 9aac61e: `neon docs search` prints each result as a "Title › Section" line cut to the terminal width, with the full URL under it, instead of a three-column table that wrapped in narrow terminals. JSON and YAML output are unchanged.

## 8.10.1

### Patch Changes

- 7398b8d: `neon docs search` tells the Neon search service it is the CLI, with the CLI version and the detected coding agent, so searches can be counted by caller. With `--no-analytics` it asks the service to record nothing.

## 8.10.0

### Minor Changes

- f1b2376: Add `neon docs search <query>` to search neon.com (docs, API reference, PostgreSQL tutorial, guides, FAQs, changelog, and blog) from the terminal, with `--category` and `--limit`. It needs no Neon login.

### Patch Changes

- f3596ca: `neon login --keyring` on Windows no longer fails after the browser step. OAuth sessions now store only the fields the CLI reads, which fits Windows Credential Manager's 1,280-character limit, and a credential that still doesn't fit fails before anything is written with a message that names the command to run instead.

## 8.9.0

### Minor Changes

- 049b64c: Analytics now gives each installation a random anonymous id, stored as `anonymous_id` in the config directory, and sends it as `anonymousId` with every event. Signed-out commands keep the shared "anonymous" user id, so existing queries on it still work, and once a command knows the user it sends the real user id with the same anonymous id so the earlier events can be linked to the account. The id isn't created in CI or with `--no-analytics`.

### Patch Changes

- Updated dependencies [8b0e72b]
- Updated dependencies [cb6a151]
  - @neon/sdk@7.4.0
  - @neon/config@1.9.3
  - @neon/config-runtime@1.10.2

## 8.8.0

### Minor Changes

- 6ea34bc: `neon claim create --region-id <region>` and `neon init --claimable --region-id <region>` create the claimable project in that region. Without the flag, the project is still created in `aws-us-east-2`. `claim create` output now includes `region_id`.

## 8.7.2

### Patch Changes

- Updated dependencies [0cee585]
- Updated dependencies [8ac70da]
  - @neon/sdk@7.3.0
  - @neon/config@1.9.2
  - @neon/config-runtime@1.10.1

## 8.7.1

### Patch Changes

- 9b6eadd: `neon bootstrap` prints `Installing dependencies with <package manager>…` before it runs the install.

## 8.7.0

### Minor Changes

- abbd5a8: Add `neon realtime rotate-secret` to replace a branch's Realtime shared secret. The command waits for rotation to complete by default; pass `--no-wait` to return after submitting the request.

## 8.6.1

### Patch Changes

- b43cffd: `neon init` now prints `neon config plan`, `neon deploy`, and the optional branch and agent-skills steps after every new `neon.ts`, including the default Postgres-only one. With `--no-config`, it suggests `neon config init`. The deploy step reads "Deploy to your Neon project:".

## 8.6.0

### Minor Changes

- e88863a: `neon dev` loads the project's `.env`, then `.env.local`, which overrides it, into the environment before evaluating `neon.ts`, so Function env values such as `process.env.DISCORD_PUBLIC_KEY!` resolve locally. Variables already set in the shell win. `neon dev --env <file>` loads only that file, like `neon deploy --env`.

### Patch Changes

- 8a4387f: `neon init` now pulls environment variables after writing `neon.ts`, so `.env.local` includes the AI Gateway and Functions variables for the services you selected. The next steps now point to the Neon agent skills, `neon dev` when Functions are selected, `neon checkout dev --create`, `neon config plan`, and `neon deploy`.

## 8.5.0

### Minor Changes

- d123ab5: Neon Realtime works against the production API. `neon realtime` (including `neon realtime subscribe`), `neon config add realtime`, `--services realtime`, and `preview.realtime` in `neon.ts` no longer require `NEON_API_HOST` to point at staging, and `neon env pull`, `neon config status`, and `neon dev` read the branch's Realtime state again. `pullConfig` and `inspect` read Realtime by default; pass `realtime: false` to skip it.

### Patch Changes

- 7413f64: Rename Realtime subscription output events from `reset` and `batch` to `rows` and `changes`, matching the SDK terminology.
- 72576e7: Add `neon-realtime` to `neon skills`. `neon skills -y` and `neon init -y` install it with the other default Neon skills.
- Updated dependencies [d123ab5]
  - @neon/config-runtime@1.10.0

## 8.4.5

### Patch Changes

- e952716: List top-level commands alphabetically in `neon --help` so commands are easier to find.
- f145dbc: Move the Realtime query subscription command from `neon subscribe` to `neon realtime subscribe`.

## 8.4.4

### Patch Changes

- 37e0381: When a successful Neon API response has a body that cannot be parsed, commands now fail with `Could not read the Neon API response (<status>) to <path>: <reason>` instead of crashing with `TypeError: Cannot read properties of undefined`.

## 8.4.3

### Patch Changes

- fb929cd: Make `neon subscribe` terminal output an append-only live-query view with target details, lifecycle states, one initial snapshot, and compact transaction summaries, while preserving JSON Lines and YAML event streams for agents and scripts.

## 8.4.2

### Patch Changes

- edc3bed: Install the WebSocket transport required by `neon subscribe` so direct Realtime subscriptions work from clean and global CLI installations.

## 8.4.1

### Patch Changes

- 3c08c9b: Arguments after `--` on `neon psql`, `neon connection-string --psql`, `neon branches create --psql`, and `neon projects create --psql` now reach psql exactly as typed. Numeric-looking values were rewritten (`1e3` became `1000`), and the embedded psql crashed on them.
- aeff82c: Neon Realtime is staging-only for now. Outside `NEON_API_HOST` / `--api-host` pointing at `https://console-stage.neon.build/api/v2`, `neon realtime`, `neon subscribe`, `neon config add realtime`, `--services realtime`, and a `neon.ts` that declares `preview.realtime` fail with "Neon Realtime is coming soon!", and `neon env pull`, `neon config status`, and the env pull in `neon init` / `link` / `checkout` no longer read Realtime. `pullConfig` and `inspect` read Realtime only with `realtime: true`.
- 65c1fca: A single-value flag given twice with different values (`--parent a --parent b`, `--branch a --branch b`, `-o json --output yaml`) now fails with `--<flag> was given more than once. Pass it at most once.` It used to crash, look up a branch named `a,b`, or fall back to table output. The same value given twice still works.
- Updated dependencies [aeff82c]
- Updated dependencies [5f572b6]
  - @neon/config-runtime@1.9.1
  - @neon/sdk@7.2.0
  - @neon/config@1.9.1

## 8.4.0

### Minor Changes

- 681014f: Add `neon subscribe` for streaming a live SQL query in the terminal. It uses the linked project and branch by default, supports explicit project and branch flags, and can print complete snapshots or raw Realtime change events.
- 33325b3: Add Realtime as a branch-level preview feature in `neon.ts`. `neon init --services realtime` and `neon config add realtime [--allowed-origin <origin>]` declare it for plan and deploy, while `neon realtime enable` and `neon realtime disable` manage the selected branch directly.
- 5e276fd: Expose the Realtime WebSocket URL and server-only secret through `@neon/env` and `neon env pull`. Config-aware pulls wait for asynchronous Realtime provisioning before returning `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`; applications derive the database name from `DATABASE_URL`.

### Patch Changes

- Updated dependencies [025988c]
- Updated dependencies [33325b3]
- Updated dependencies [5e276fd]
  - @neon/sdk@7.1.0
  - @neon/config@1.9.0
  - @neon/config-runtime@1.9.0

## 8.3.6

### Patch Changes

- bb25e72: When Neon Auth can't be provisioned on a branch (for example because the database already has a `neon_auth` schema), `neon neon-auth enable` now shows the API's reason instead of "Neon Auth is not enabled for this branch", and in that case `neon deploy` / `neon config apply` no longer append a hint about name collisions.
- Updated dependencies [bb25e72]
  - @neon/config@1.8.7
  - @neon/config-runtime@1.8.1

## 8.3.5

### Patch Changes

- d022d4d: `neon connection-string` and `neon inspect db` no longer fail with "Multiple roles found" on a branch with the Data API or Neon Auth enabled. Without `--role-name` they connect as `neondb_owner`, or as the only role besides the Data API and Neon Auth roles, the same role `neon env pull` writes into `DATABASE_URL`.

## 8.3.4

### Patch Changes

- 299e18c: `neon inspect db` resolves the branch and lists its databases once, and reads endpoints, roles, and databases together: about 0.5 s faster per run.

## 8.3.3

### Patch Changes

- b90d951: Table labels spell abbreviations the usual way: `ID`, `URL`, `MiB`, `PIDs`, and similar, instead of `Id`, `Url`, `Mib`. JSON and YAML output are unchanged.

## 8.3.2

### Patch Changes

- 984ca08: `neon init -y` no longer stops partway when it cannot authenticate. Without credentials, `--org-id`, `--project-id`, and `--branch` write `.neon` offline alongside `neon.ts`, and init prints `neon login` as the next step; with fewer account flags it prints the `neon link` command to run after signing in. With an organization or project-scoped API key, MCP is configured with OAuth instead of failing to mint a key, and init goes on to link the project. With `--mcp-auth api-key`, init finishes linking and `neon.ts` first, then reports the MCP failure with the `neon mcp` commands to retry.

## 8.3.1

### Patch Changes

- 6f5c8f3: Installing the CLI on Node 22.0–22.11 or 23.0–23.1 no longer prints an `EBADENGINE` warning for `@sentry/core`.
- c9e4494: `neon snapshots restore` and `update` skip the snapshot listing when given a snapshot id, and `create` and `schedule get` / `set` skip the branch listing when given a branch id: one request fewer each.

## 8.3.0

### Minor Changes

- ba93268: The CLI reports internal bugs (a `TypeError`, `ReferenceError`, `RangeError`, or `SyntaxError` that ends a command) to Neon's Sentry. Errors the CLI prints for you to act on are not reported. `--no-analytics` turns error reports off along with analytics.

  `neon branches create --expires-at` and `neon branches set-expiration --expires-at` now reject a value that is not a date with `Invalid --expires-at value: "<value>". Use an RFC 3339 timestamp, e.g. 2025-12-31T23:59:59Z.` instead of `Invalid time value`.

### Patch Changes

- 5ee1da6: `neon env pull` names the branch in its summary (`Pulled 6 Neon variables into .env.local from branch dev (br-…)`) instead of printing a separate `→ Pulling env from branch` line first.
- 900128c: `neon init` without a terminal and without `-y` now prints the command to run instead, `neon init -y`, ahead of the option to run it in a terminal, and points to `neon init --help` for the flag that sets each step.

## 8.2.0

### Minor Changes

- 615f02a: `neon deploy` and `neon config apply` ask before applying to a protected branch or overriding settings the branch already has, and show the settings they would override. Without a terminal, or with `-o json|yaml`, they exit 1 before changing anything and name the flag to pass: `--allow-protected`, `--update-existing`, or `-y` for both. Applying to a protected branch now needs that confirmation; before, `--allow-protected` had no effect and the apply went ahead. `-y` / `--yes` now covers both confirmations instead of only `--update-existing`.

### Patch Changes

- e6f18cc: Informational lines on stderr no longer start with `INFO:`. Results, negative answers such as `neon config status --current-branch` printing "No branch pinned", progress, and next steps print plain; only `WARNING:` and `ERROR:` keep a prefix. A failed best-effort API key revocation (for example during `neon profile remove`) now prints `WARNING:` with the command to revoke it by hand, and `neon checkout` in a terminal no longer prints `ERROR:` before asking whether to create a missing branch or link a project.
- Updated dependencies [615f02a]
  - @neon/config-runtime@1.8.0
  - @neon/config@1.8.6

## 8.1.0

### Minor Changes

- 755e04c: `neon login` is the sign-in command, and `neon auth` still works as its alias. Help, errors, and docs now say `neon login`. `neon login --profile <name>` creates a new profile the way `neon auth --profile <name>` did, instead of failing with `Unknown profile`.

### Patch Changes

- c97f8ce: `neon deploy` and `neon config apply` accept `-y` / `--yes` as aliases of `--update-existing`, instead of failing with `Unknown argument: y`.
- 4a76d51: `neon init --services` and `neon config init --services` accept `postgres` for a Postgres-only `neon.ts`, alone or next to other services. `none` is no longer accepted; use `postgres`.
- 3c36034: `neon me` with no usable credential exits 1 with `Not signed in` and the `neon login` command to run, instead of opening a browser sign-in and waiting up to 60 seconds.
- Updated dependencies [755e04c]
  - @neon/config@1.8.5
  - @neon/config-runtime@1.7.7

## 8.0.12

### Patch Changes

- 7a99284: `neon checkout` makes one fewer request and reads the project while it resolves the branch, so it finishes sooner. Output, `.neon`, and `.env.local` are unchanged.

## 8.0.11

### Patch Changes

- 5f41e0e: `neon functions deploy` checks the new deployment after 200 ms instead of 2 s, backing off to 2 s for longer builds, so a small deploy finishes about 2 s sooner. Its table output is one block headed by the function, with the URL first and the deployment ID labeled; `functions get` and `functions list` use the same labels. JSON and YAML output is unchanged.

## 8.0.10

### Patch Changes

- 6ee6bb5: `neon env pull`, and the env pull bundled into `checkout`, `deploy`, and `config apply`, now print the written variables grouped by service, with new credential values marked `*`, replacing the single long `INFO:` line. A pull that writes object storage or AI Gateway credentials also finishes sooner: the storage read, both credential reveals, and the AI Gateway model check now run concurrently.
- Updated dependencies [d1ddfe5]
  - @neon/sdk@7.0.1
  - @neon/config@1.8.4
  - @neon/config-runtime@1.7.6

## 8.0.9

### Patch Changes

- 79d5dad: `neon link` makes two fewer requests and starts independent reads together, so it finishes sooner. Its summary now shows the project name, relative paths, and the pulled env vars grouped by service, with new credential values marked `*`. `neon checkout` and `neon env pull` without a `neon.ts` also skip a repeated branch listing.

## 8.0.8

### Patch Changes

- 5c5e0b6: `neon deploy` / `neon config apply` make two fewer requests and start their first reads together, so they finish sooner. `neon config plan` and `neon env pull` benefit too. `pushConfig()`, `apply()`, and `plan()` in `@neon/config-runtime` start the project, branch, and endpoint reads together; their results and errors are unchanged.
- Updated dependencies [5c5e0b6]
  - @neon/config-runtime@1.7.5

## 8.0.7

### Patch Changes

- b335209: `neon auth` ends with `Auth complete (profile <name>)`, so you can see which profile the new sign-in was saved to.

## 8.0.6

### Patch Changes

- be16e76: `neon status` / `neon config status` start the project, branch, endpoint, and database reads together, so they return faster, and the table output shows a readable summary plus function, bucket, and credential tables instead of raw JSON. `inspect()` and `pullConfig()` in `@neon/config-runtime` start those reads together; their results and errors are unchanged. JSON, YAML, and `--config-json` output is unchanged.
- Updated dependencies [be16e76]
  - @neon/config-runtime@1.7.4

## 8.0.5

### Patch Changes

- 38234f7: With analytics on, commands no longer wait for the CLI's account lookup before they start, so they reach the Neon API about 180ms sooner. Analytics events are unchanged.

## 8.0.4

### Patch Changes

- ed50405: `neon orgs list` marks the organization the directory is linked to with `[current]` and shows each organization's plan in table output. JSON and YAML output is unchanged.

## 8.0.3

### Patch Changes

- 197fa4f: `neon neon-auth oauth-provider add` and `update` look up the callback URL while the provider is being saved instead of afterwards. `neon neon-auth` output aligns each block's labels, `status` shows the branch name next to its ID, and `NO_COLOR` now turns off colors in these blocks. JSON and YAML output is unchanged.

## 8.0.2

### Patch Changes

- ed8d04d: Add `neon feedback --message` to send anonymous feedback to Neon without logging in.
- b49ce82: `neon roles list`, `create`, and `delete` name the branch in their table output (for example `Roles on main`), and an empty list prints `No roles on <branch>.`. `neon roles create` now shows the generated password in table output too; the API returns it only once. JSON and YAML output is unchanged.
- d9a8610: `neon roles create --no-login` now creates a role that cannot log in. Before, the flag was ignored and the role was created with a password; only `--no-login=true` worked.

## 8.0.1

### Patch Changes

- 29bcf84: `neon psql` (and `--psql` on `connection-string`, `projects create`, and `branches create`) starts psql without first waiting for analytics to upload; the upload finishes while psql runs. The launch line now names the target, for example `Neon connection: neondb as neondb_owner on ep-…; launching psql...`.

## 8.0.0

### Major Changes

- 7aa359f: `neon.ts` and the default `.env` / `.env.local` now come from one project directory: the directory holding the `.neon` in use (the nearest one at or above cwd, or `--context-file`), or cwd when there is none. A `neon.ts` above that directory no longer applies; pass `--config <path>` to use another file. `neon init` always sets up the current directory and creates a `package.json` there before installing `@neon/config` and `@neon/env`.

  Migrating:

  - A `neon.ts` at a repo root with no `.neon` beside it is no longer found from sub-directories: run `neon link` at the root, or pass `--config`.
  - With a root `.neon`, a sub-directory's own `neon.ts` is no longer used: move it next to `.neon`, or pass `--config`.
  - Running `env pull` from a sub-directory of a linked project now writes the project directory's `.env.local`; pass `--file` to keep writing elsewhere.
  - `neon-env` finds `.neon` past a nested `.git`, the same way `neon` does, and reads `.env.local` from the project directory even when `--config` points elsewhere.

### Patch Changes

- e09978d: `neon me` shows which credential the command used (for example `OAuth (profile DEFAULT)`, `API key (profile dbx)`, `API key (--api-key)`, or `API key (NEON_API_KEY)`), shows the full name, and no longer shows `Projects Limit 0`. JSON and YAML output is unchanged.

## 7.0.8

### Patch Changes

- 41889dc: `neon databases list`, `create`, and `delete` name the branch in their table output (for example `Databases on main`), and an empty list prints `No databases on <branch>.`. JSON and YAML output is unchanged.

## 7.0.7

### Patch Changes

- 23d02b2: `neon projects list` requests your projects and the projects shared with you at the same time, so it returns faster, and the table marks the project the directory is linked to with `[current]`. The `neon projects get` table now shows the Postgres version, organization, default compute size, and history retention. JSON and YAML output is unchanged.

## 7.0.6

### Patch Changes

- a0563b9: A failed API request with no error message now prints `ERROR: HTTP <status> <text> | <path>` instead of exiting silently. `neon api -i` prints the failed response's status, headers, and body. In a terminal, `neon api` colors its JSON, `-i` status line, and `--list` methods; piped output stays plain.

## 7.0.5

### Patch Changes

- 6ba59b2: `neon connection-string` looks up the branch's endpoints, roles, and databases at the same time, so it returns faster. Its output is unchanged.

## 7.0.4

### Patch Changes

- 6afdec5: `neon branches get <name>`, `reset <name> --parent`, `restore <name> ^parent`, and `schema-diff` between two branch names make one fewer API request. In table output, branch names carry colored `[default]`, `[protected]`, and `[current]` labels, displayed branch states are colored, `branches get` shows the parent, creator, and last reset, and colors honor `NO_COLOR`. Scripts that read fields from table output should switch to `-o json`, for example `neon branches get main -o json | jq -r .name`, since a name cell can now read `[default] main`.

## 7.0.3

### Patch Changes

- 9a45999: Commands start faster: the CLI now loads only the code for the command you run. `neon --help` and `neon --version` take about half as long.

## 7.0.2

### Patch Changes

- ba25f0d: Terminal commands on macOS and Linux warn once a day when more than one `neon` install is on PATH. When one of them is Homebrew, the warning recommends `brew uninstall neonctl`, which leaves `neon` running the other install, such as npm.

## 7.0.1

### Patch Changes

- 8432547: Nested parent commands such as `neon config add` and `neon snapshots schedule` print their help and exit 0 when run without a subcommand. A missing required argument, an unknown subcommand, or an invalid option value now prints that command's help to stderr above the error.

## 7.0.0

### Major Changes

- add1b82: Remove snapshot slugs. The Management API no longer accepts or returns `slug`, so `snapshots.create({ slug })` and `Snapshot.slug` (SDK, tools) and `neon snapshots create --slug` (CLI) are gone; snapshots resolve by id or unique name.

### Patch Changes

- Updated dependencies [add1b82]
  - @neon/sdk@7.0.0
  - @neon/config@1.8.3
  - @neon/config-runtime@1.7.3

## 6.4.0

### Minor Changes

- 30f98c4: Add `neon config add <auth|data-api|ai-gateway|function <slug>|bucket <name>>`, which declares a service in an existing `neon.ts` (creating the handler file for a function) without rewriting the rest of the file.

## 6.3.0

### Minor Changes

- 1696ac3: Allow interactive init and bootstrap agent setup steps to be skipped, including selecting skills and MCP agents independently in init.

### Patch Changes

- b786ebd: The Neon plugin pickers in `neon init`, `neon plugins`, and `neon bootstrap` no longer preselect GitHub Copilot CLI or Grok Build when `copilot` or `grok` is not on PATH. They are still listed and can be selected.
- 7687811: `neon init -y` and `neon plugins -y --global` no longer fail on GitHub Copilot CLI or Grok Build when `copilot` or `grok` is not on PATH. `neon plugins` skips them with a warning, and `neon init` installs Neon skills and MCP for them instead.

## 6.2.4

### Patch Changes

- 37acc0c: Refresh the browser sign-in confirmation with a responsive design, a copyable prompt to set up Neon agent skills and the Neon MCP server, and a link to the agent tooling documentation.

## 6.2.3

### Patch Changes

- CLI usage telemetry now records when a command runs inside Cursor, OpenCode, Gemini CLI or GitHub Copilot CLI, alongside Claude Code and Codex. Commands, flags and output are unchanged.

## 6.2.2

### Patch Changes

- Updated dependencies [68e59c2]
  - @neon/sdk@6.1.2
  - @neon/config@1.8.2
  - @neon/config-runtime@1.7.2

## 6.2.1

### Patch Changes

- Updated dependencies [7e1b4d2]
  - @neon/sdk@6.1.1
  - @neon/config@1.8.1
  - @neon/config-runtime@1.7.1

## 6.2.0

### Minor Changes

- 64062a6: Add experimental lifecycle hooks (`experimental.hooks` in `neon.ts`) and a `neon git` command group for syncing the checked-out Neon branch to your git branch.

  `checkout` runs `checkout.before` (can rewrite the branch name to check out) and, only when it actually creates a branch, `create.before` (can abort the create) — then, once the branch is pinned, `checkout.after` and `create.after` with the resolved branch env. `deploy` runs `deploy.before` before applying `neon.ts` and `deploy.after` once the apply succeeds.

  `neon git install` installs a `post-checkout` git hook that runs `neon git sync`, mapping the current git branch to a Neon branch (sticky once resolved) and delegating to `neon checkout`. `neon git status` shows the mapping and hook state; `neon git cleanup` prunes stale mappings and, with `--prune-neon-branches`, deletes the orphaned Neon branches (never the default or a protected branch); `neon git uninstall` removes the hook.

### Patch Changes

- Updated dependencies [64062a6]
- Updated dependencies [64062a6]
  - @neon/config-runtime@1.7.0
  - @neon/config@1.8.0

## 6.1.0

### Minor Changes

- 8b2823c: Add `--slug` on `snapshots create`, print snapshot slugs, and resolve snapshots by slug after id and unique name.

### Patch Changes

- efb7a99: `neon plugins` (and the plugin install step of `neon init`) now prints a progress line for each coding agent before installing into it, e.g. `Installing the Neon plugin for Cursor (1/2)...`, instead of staying silent between agents.

  `neon init` and `neon bootstrap` no longer re-execute the `neon` binary as a child process to install the plugin, skills, and MCP config, or to pull env vars — they call the same code `neon plugins` / `neon skills` / `neon mcp` / `neon env pull` call, in-process. Faster (no extra CLI boot per step). A failed step now surfaces its real, detailed error directly instead of that plus a separate generic `` `neon plugins ...` failed. `` wrapper — no information lost, just no duplicate line. Retry commands are unchanged.

## 6.0.0

### Major Changes

- c06c3d8: `neon init -y` is Recommended setup: detected agents, link when authenticated, and a default neon.ts. `-y` with `--skill`, MCP flags, `--no-agent-setup`, or `--claimable` is Custom. Init now sets up the current directory in place and no longer accepts template flags. `--mcp-config-location` controls where init writes MCP config, and `--mcp-project-scoped` limits MCP tools to the linked project. Interactive plugins, skills, mcp, init, and bootstrap install after the last picker. When no agents are detected, Recommended writes the default skills in this directory.

### Patch Changes

- 0109e36: Tighten the gap between E and O in the `neon init` banner.
- 69e69b2: Notify terminal users when a newer CLI version is available and print the matching package-manager or Homebrew upgrade command.
- Updated dependencies [5f8ac0a]
  - @neon/sdk@6.1.0
  - @neon/config@1.7.3
  - @neon/config-runtime@1.6.3

## 5.0.1

### Patch Changes

- 3061d9f: Explain API-key authentication and named profiles in auth and login help.

## 5.0.0

### Major Changes

- 33b1e4d: `neon link` always writes a complete `.neon` (organization when the project has one, project, and branch). Org-only, unpinned, and `--no-checks` writes without `--branch` now fail.

### Patch Changes

- 375351b: Drop "Neon Platform Beta" from `neon logs` help and neon.ts unavailable-feature errors.
- 9b5e00a: `neon link -y` selects the only organization and project, or prints their IDs and the flag to pass, instead of opening a picker.
- Updated dependencies [375351b]
  - @neon/config@1.7.2
  - @neon/config-runtime@1.6.2

## 4.22.0

### Minor Changes

- b8fa571: `neon skills` accepts `neon-auth` and includes it in the default install set.

## 4.21.1

### Patch Changes

- fe4070e: Name `aws-us-east-1` and `aws-ap-southeast-1` in neon.ts unavailable-feature errors and `neon logs` help.
- Updated dependencies [fe4070e]
  - @neon/config@1.7.1
  - @neon/config-runtime@1.6.1

## 4.21.0

### Minor Changes

- 626b3c7: Declare Function triggers as a top-level keyed map in neon.ts. Nested `functions.*.triggers` is removed. `storage_object_created` is supported alongside `schedule`. `neon triggers create --bucket` creates a storage trigger.

### Patch Changes

- Updated dependencies [626b3c7]
  - @neon/config@1.7.0
  - @neon/config-runtime@1.6.0

## 4.20.0

### Minor Changes

- 6fffc2a: AI Gateway, Functions, and Object Storage in neon.ts are GA as top-level `aiGateway`, `functions`, and `buckets`. The same keys still work under `preview` (deprecated); `neon config apply` / `deploy` warn that they can be lifted.

### Patch Changes

- Updated dependencies [6fffc2a]
  - @neon/config@1.6.0
  - @neon/config-runtime@1.5.0

## 4.19.0

### Minor Changes

- c5a18f8: `neon init --services` and `neon config init --services` accept `data-api`. Selecting it writes `dataApi: true` and `auth: true` (the default Data API provider requires Auth).

## 4.18.1

### Patch Changes

- 345568a: `neon triggers` enable, disable, and update send the existing trigger `type`, so `storage_object_created` triggers can be patched.
- Updated dependencies [345568a]
  - @neon/sdk@6.0.0
  - @neon/config@1.5.1
  - @neon/config-runtime@1.4.1

## 4.18.0

### Minor Changes

- 7d4b4ee: Declare function custom domains in neon.ts. The static list applies on the default branch; other branches need an explicit list. `plan` / `apply` register or retarget them and print CNAME targets.

### Patch Changes

- Updated dependencies [7d4b4ee]
  - @neon/config@1.5.0
  - @neon/config-runtime@1.4.0

## 4.17.4

### Patch Changes

- Updated dependencies [b9907b8]
  - @neon/sdk@5.0.0
  - @neon/config@1.4.3
  - @neon/config-runtime@1.3.3

## 4.17.3

### Patch Changes

- 0607d8e: Name `aws-eu-central-1` alongside `aws-us-east-2` in neon.ts unavailable-feature errors and `neon logs` help.
- Updated dependencies [0607d8e]
  - @neon/config@1.4.2
  - @neon/config-runtime@1.3.2

## 4.17.2

### Patch Changes

- Updated dependencies [ad78f8b]
  - @neon/sdk@4.2.0
  - @neon/config@1.4.1
  - @neon/config-runtime@1.3.1

## 4.17.1

### Patch Changes

- 9e553ab: Subcommand `--help` lists that command's flags first and points at `neon --help` for globals.
- 26f29be: `neon --help` now prints on stdout, so pipes and `grep` see it. Piped help wraps on word boundaries instead of splitting words mid-line.
- 0a19bdc: `--output json` now ends with a newline, like `--output yaml` and the table output already did. Piped and redirected JSON no longer runs into the next line.
- c7432f9: Fix `neon init` to finish coding-agent setup before starting its built-in project linking flow.

## 4.17.0

### Minor Changes

- e1e834a: `env pull` / `fetchEnv` reveal the platform default AI Gateway and object-storage credentials instead of minting a combined branch credential. `neon.ts` functions can declare schedule triggers that apply after deploy.

### Patch Changes

- Updated dependencies [e1e834a]
  - @neon/config@1.4.0
  - @neon/config-runtime@1.3.0

## 4.16.0

### Minor Changes

- 3d6be94: Add `neon triggers` and `neon credentials` commands for scheduled function triggers and branch-scoped credentials.

### Patch Changes

- e069f88: Let `neon init` set up an empty directory without a template, and honor the choice to skip neon.ts.

## 4.15.0

### Minor Changes

- 475686f: `neon checkout <name> --create` creates a missing named branch, then pins it.

### Patch Changes

- 1712d73: Ignore `node_modules/` when the CLI installs the packages needed for a Neon config.
- Updated dependencies [0d4dd06]
  - @neon/sdk@4.1.0
  - @neon/config@1.3.3
  - @neon/config-runtime@1.2.4

## 4.14.6

### Patch Changes

- ae5d526: `.neon` from `neon claim create` is the project id and branch only. Later commands use the identity assertion file, so `neon checkout` no longer drops Claimable auth.
- f991894: `neon inspect db --db-url` connects with the connection string and no longer opens a browser login.

## 4.14.5

### Patch Changes

- a2f6012: `neon claim create --file` and `neon env pull --file` keep an absolute path instead of joining it onto the working directory.

## 4.14.4

### Patch Changes

- 9434724: `neon env pull` works on unclaimed Claimable Neon projects. A `neon.ts` that only declares Postgres, Auth, and the Data API is honored; one that names AI Gateway, Functions, or Object Storage fails until the project is claimed. `neon claim create` writes the same vars as that pull.
- Updated dependencies [bb909d2]
- Updated dependencies [640adad]
- Updated dependencies [86baf96]
- Updated dependencies [fae6ba7]
- Updated dependencies [df4dfc2]
- Updated dependencies [780119e]
  - @neon/sdk@4.0.0
  - @neon/config@1.3.2
  - @neon/config-runtime@1.2.3

## 4.14.3

### Patch Changes

- Updated dependencies [9ac65e5]
- Updated dependencies [ed53d40]
- Updated dependencies [0474691]
- Updated dependencies [79494fe]
  - @neon/sdk@3.2.0
  - @neon/config@1.3.1
  - @neon/config-runtime@1.2.2

## 4.14.2

### Patch Changes

- fc95f62: A top-level command that only has subcommands (`neon claim`, `neon env`, `neon logs`, …) prints that command's help when you run it with no subcommand, instead of an error that says to run `--help`.

## 4.14.1

### Patch Changes

- Updated dependencies [676b559]
  - @neon/config@1.3.0
  - @neon/config-runtime@1.2.1

## 4.14.0

### Minor Changes

- 1ac60bd: `neon checkout --env <file>` loads that .env file before applying neon.ts when checkout creates a branch, the same as `neon deploy --env`. Checking out an existing branch ignores `--env`.
- fac2226: `neon.ts` `dataApi: false` disables the Data API on deploy. `neon claim create` sends the Data API create body from neon.ts, including an external JWKS.
- 915f429: `neon env pull` writes `NEON_FUNCTION_<SLUG>_BASE_URL` from the branch connection host for each `neon.ts` function (deployed or not). `--service functions` still lists live functions. `neon dev` injects `http://localhost:<port>`. `parseEnv` requires a URL; `fetchEnv` types `env.functions.<slug>.baseUrl` as `string`.
- ba16d4d: List, register, and delete branch custom domains on the SDK, tools, and CLI. v1 points a domain at a function.

### Patch Changes

- 0a39157: Keep the OAuth session across a token refresh, a concurrent command, and a 401 from an expired access token. A dead session is reported instead of opening a browser.
- c2030a5: `neon deploy --help` and `neon functions deploy --help` now say which command is the neon.ts full deploy and which is the manual/targeted path, and that `neon deploy --env` is a .env file. An unset Function env value in neon.ts tells you to set it or omit the key, not to coerce with `?? ""`.
- 09f01b9: `neon env pull` (and the pull bundled into `link` / `checkout`) loads neon.ts even when function env vars are unset, so it can still write `NEON_FUNCTION_*_BASE_URL`. `neon dev`, `neon-env run`, and `defineConfig` still reject those missing values.
- Updated dependencies [fac2226]
- Updated dependencies [c2030a5]
- Updated dependencies [09f01b9]
- Updated dependencies [ba16d4d]
  - @neon/config@1.2.0
  - @neon/config-runtime@1.2.0
  - @neon/sdk@3.1.0

## 4.13.1

### Patch Changes

- `neon ask` sends `x-neon-source: cli` on POST `/ask`.

## 4.13.0

### Minor Changes

- dab4540: Add `neon ask --prompt` to ask the hosted Neon assistant about Neon, with no login. A TTY shows a spinner, then streams the reply. CLI analytics includes that prompt text.

## 4.12.0

### Minor Changes

- 59a05ea: Add a per-function `bundler` option so a function's `source` can be shipped without esbuild.

  `neon.ts` functions accept `bundler`, defaulting to `"esbuild"`. A directory source is bundled from the first of `index.ts`, `index.js`, `index.mjs`. Set `"none"` to zip a prebuilt directory (or a single `index.mjs` / `index.js` file) as-is. `neon function deploy --no-bundle` is the CLI form. An inline `(fn) => Promise<FunctionBundle>` returns a file map. `externalPackages` remains esbuild-only.

### Patch Changes

- Updated dependencies [59a05ea]
  - @neon/config@1.1.0
  - @neon/config-runtime@1.1.0

## 4.11.1

### Patch Changes

- 4ddfe65: `neon skill` and `neon plugin` are aliases of `neon skills` and `neon plugins`.

## 4.11.0

### Minor Changes

- 2e7c936: `neon init -y` / `neon bootstrap --default`, `neon skills -y`, `neon plugins -y`, and `neon mcp -y` install into detected agents: project folders (or installed apps with `--global` / default `mcp -y`), else the host CLI agent. `--agent <name>` on `skills`, `plugins`, `mcp`, `init`, and `bootstrap` names coding agents and skips agent selection. `init` and `bootstrap` pass `--agent` to plugins, or to skills and mcp, not both. If `skills` / `plugins` / `mcp` `-y` finds none, the command names `--agent`. `link` has no `--agent`.

## 4.10.2

### Patch Changes

- 19b64a8: Group the top-level `neon init` and `neon bootstrap` setup questions before running the selected steps. Install dependencies last unless `neon.ts` must be evaluated for linking. Restore the NEON banner, remove `claimable-postgres` from skill selection, and print a completion summary.

## 4.10.1

### Patch Changes

- 7c6ec56: Rank `inspect db stalled-queries` by the oldest query group first.

## 4.10.0

### Minor Changes

- 33aac59: `neon api <path> --describe` prints the OpenAPI request shape for a route. Body field names are dotted for `-F`.

## 4.9.0

### Minor Changes

- 64d0333: `projects create` and `branches create` accept `--no-secrets` to omit connection URIs from command output.

## 4.8.0

### Minor Changes

- 599c69c: `neon link --project-id` pins the project's only branch. Several branches prompt in a TTY, pin the default with `-y`, or stay unpinned for `neon checkout`.
- 53b2e72: `neon init` in an empty directory is `neon bootstrap` (scaffold, agent tooling, link). In an existing app it installs a plugin or skills+MCP, links, then writes neon.ts. `neon bootstrap` offers the same agent tooling after scaffolding; `--default` also runs `link --yes`.

## 4.7.1

### Patch Changes

- Updated dependencies [4211669]
  - @neon/sdk@3.0.0
  - @neon/config@1.0.5
  - @neon/config-runtime@1.0.5

## 4.7.0

### Minor Changes

- 9530c77: `neon link --agent` is removed. List orgs with `orgs list --output json` and projects with `projects list --org-id <org-id> --output json`. Link with `--project-id`, or create with `--org-id --project-name --region-id`.

## 4.6.0

### Minor Changes

- e6a4174: `neon bootstrap --agent` is removed. List templates with `--list-templates --output json` (or yaml). Scaffold with `--template` or `--default`.

## 4.5.2

### Patch Changes

- e869e9e: `neon skills --help`, `neon mcp --help`, and `neon plugins --help` list supported agents and the install catalogs: skill ids with source repos, the `neon-postgres` plugin contents, and the MCP server URL plus `neon mcp -y` defaults.

## 4.5.1

### Patch Changes

- Updated dependencies [9b322e7]
  - @neon/sdk@2.3.0
  - @neon/config@1.0.4
  - @neon/config-runtime@1.0.4

## 4.5.0

### Minor Changes

- 512baf3: Add `neon claim` and its `claimable` alias for creating, using, claiming, listing, and deleting temporary Claimable Neon projects without an account. `status`, `accept`, and `delete` take an optional project id from `claim list`. `list` prints `state` from the assertion clock and the project expiry, and `delete` drops a local record after the identity assertion expires. `create` prints CLI service names and `project_expires_at`.

  Recognize Claimable Neon capability errors in Config-as-Code so unavailable pre-claim services keep their actionable claim guidance instead of being reported as API-key failures.

### Patch Changes

- Updated dependencies [512baf3]
  - @neon/config@1.0.3
  - @neon/config-runtime@1.0.3

## 4.4.0

### Minor Changes

- bdb0db6: Add `neon plugins` to install the Neon agent plugin into coding agents. A TTY asks agents, then confirms. `-y` installs into detected agents at project scope. `--agent` names specific agents. `--global` is user scope.

### Patch Changes

- Attribute CLI telemetry to Claude Code and Codex command trees.

## 4.3.1

### Patch Changes

- 894b427: `neon mcp` mints a project-scoped API key when `--project-id` is set or a linked project is pinned, instead of an account-wide key.

## 4.3.0

### Minor Changes

- eb52252: Add `neon skills` to install Neon agent skills into coding agents. A TTY asks agents and skills, then confirms. `-y` installs the default skills into detected agents in this directory. `--skill` names specific skills. `--global` is user-level. `neon skills update` refreshes installed skills.

## 4.2.1

### Patch Changes

- 9c5ecf5: List commands print every populated column at full width on one line per row. A narrow terminal wraps the line instead of dropping or truncating columns. `neon branches list` and `neon snapshots list` show Expires At before Created At, including on get and create. `neon projects list --recoverable-only` shows Recoverable Until before Deleted At.

## 4.2.0

### Minor Changes

- 55f4bf2: Add `neon mcp` to install the Neon MCP server into coding agents. A TTY asks config location (global default), agents, API key vs OAuth, then confirms. Linked project-folder installs also ask whether to pin tools to that project. `-y` is global, detected agents, minted write API key. `--project` is config location only. `--read-only`, `--project-id` and `--category` set MCP URL query params. The minted key is always account-wide.

## 4.1.0

### Minor Changes

- 6ff43d7: Add `neon inspect db stalled-queries`, a read-only snapshot of active queries running longer than 30 seconds. Table output shows duration, wait event, blocking pids, role, query group, and query. `--output json` includes the full row.

## 4.0.0

### Major Changes

- d606a2e: `neon neon-auth config email-provider test` now sends through the custom SMTP provider saved on the branch. Only `--recipient-email` is accepted; `--host`, `--port`, `--username`, `--password`, `--sender-email`, and `--sender-name` are rejected. Save the provider first with `neon neon-auth config email-provider update --type standard`.

## 3.6.1

### Patch Changes

- Updated dependencies [93b93dc]
  - @neon/sdk@2.2.0
  - @neon/config@1.0.2
  - @neon/config-runtime@1.0.2

## 3.6.0

### Minor Changes

- 23740cd: `neon` list and get commands no longer draw box-drawing tables. Default output is space-padded columns that drop and truncate to the terminal width, or stacked `Label  value` lines for a single object. `--output json` and `--output yaml` keep the same fields; `neon profile list` reports OAuth scope as `account` in every format.
- e78f193: `neon init` honors `--profile` and `NEON_PROFILE`. `npx neon` subprocesses and agent-emitted commands include `--profile <name>` when a profile was named, and `--config-dir` when you passed it.

## 3.5.1

### Patch Changes

- Updated dependencies [5c57d00]
  - @neon/sdk@2.1.0
  - @neon/config@1.0.1
  - @neon/config-runtime@1.0.1

## 3.5.0

### Minor Changes

- 745c267: `neon init` installs the Neon MCP server through add-mcp's library and offers every agent add-mcp supports. Skills still use a fixed map from those agent ids; agents with no skills CLI id are skipped instead of falling back to Cursor.

## 3.4.0

### Minor Changes

- 5abe208: `neon inspect db` without `--database-name` now runs each database-scoped check against every database the API lists for the branch and adds a `database` column, including on a branch that has only one database. That column is new on the default invocation. Compute-wide checks still run once and keep their previous columns. Pass `--database-name` to keep the previous columns on a database-scoped check. `locks` and `long-running-queries` also report only the database you name with the flag; they previously listed sessions from every database, and `locks` printed an empty or wrong relation name for those foreign rows.

## 3.3.0

### Minor Changes

- 0b37ad5: Opt-in OS keyring storage for a CLI profile via a `"keyring"` pointer in `profiles.json`. `neon profile create` no longer takes `--force`: creating an existing name replaces it and revokes the credential it held.

## 3.2.2

### Patch Changes

- e8715cd: `neon init --agent` labels the CLI install step `neon`, and the README says init installs `neon` globally. `npm i -g neon` only puts `neon` on PATH.

## 3.2.1

### Patch Changes

- ad7cf9a: `neon init` now detects and installs the `neon` CLI instead of the retired `neonctl` alias. Version probing checks `neon` first (falling back to `neonctl` so an existing global install still counts as installed), the update check reads `npm view neon`, and auth/context lookups shell out to `neon`.

## 3.2.0

### Minor Changes

- 998728b: Add `neon open` to open the project linked in `.neon` in the Neon Console.

## 3.1.1

### Patch Changes

- 7bb17a9: Add exact environment-variable selection to `neon env pull`, and scope `fetchEnv({ keys })` work to the selected variables. Literal key lists autocomplete and narrow exactly, runtime-built lists return safely optional fields, and storage credential halves must be selected together. Pre-bound untyped key arrays that previously fell through to the full-env overload now fail type checking instead of promising unselected values.

## 3.1.0

### Minor Changes

- 5305087: Add `neon logs query`, `neon logs fields` and `neon logs field-values <field>` for reading the logs a branch's functions, object storage and Postgres computes emit. Requires Neon Platform Beta, and is currently available only for projects in `aws-us-east-2`.

### Patch Changes

- 9f51632: Install and tool commands now use your project's package manager everywhere, not just in `neon config init`

  `neon bootstrap` and the `neon init` getting-started and migration steps told agents to run `npm install`, `npm install @neondatabase/serverless`, and `npm install -D prisma` regardless of the project's lockfile — which fails outright in a pnpm project, where npm's resolver chokes on the symlinked `node_modules`. They now emit the command for the manager the project actually uses (`pnpm add -D prisma`, `bun add -D drizzle-kit`, and so on).

  The tools those steps then run follow the project too: `pnpm exec drizzle-kit migrate` and `bun run prisma generate` rather than `npx`. These are local-only forms, so a step that runs before its dependencies are installed now fails instead of silently downloading an unpinned copy of the tool.

  The global `neonctl` and `skills` installs follow the package manager that invoked the CLI instead of always using npm, and report clearly when the machine has no way to install a CLI globally.

## 3.0.0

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

- 98c4aec: Deep imports under `neon/dist/_shared/` no longer resolve. That directory holds source compiled in
  from the repo's shared trees — credential reading, and the branch-credential mint/revoke logic —
  which the `./dist/*` wildcard made importable by accident. `neon/dist/_shared/credentials.js` was
  reachable before this change. Everything else under `neon/dist/` is unaffected, and none of it was
  ever a supported surface: the CLI's entry points are the `neon` binary, `neon` and `neon/cli`.

### Patch Changes

- 98c4aec: **Breaking (`@neon/env`): the `@neon/env/runtime` entry point is removed.** It held
  `fetchEnvReusingSecrets`, which reads an env source and can mint and revoke branch credentials.
  Its only consumers were Neon's own CLIs, and a library that revokes your credentials because you
  imported it is one you cannot safely embed — so it is now internal shared source rather than a
  published path. If you were importing it, use the `neon` CLI (`neon env pull`, `neon dev`), which does this for you. Rolling your own is possible but the hard part is not storing the secret — it is **verifying** it: a persisted secret is only reusable if it still names a live credential on that branch, unrevoked, unexpired, and carrying every scope the policy needs. A presence check cannot tell a real secret from a `.env.example` placeholder, which is the bug 0.12.0 shipped a fix for. `credentialScopesSatisfied` and `deriveCredentialScopes` from `@neon/config/v1`, plus `listCredentials` / `createCredential` / `revokeCredential` on a `NeonApi`, are the pieces.

  Everything else is unchanged: `fetchEnv`, `parseEnv`, `toEntries` and `NEON_ENV_VAR_KEYS` stay on
  `@neon/env` with the same signatures, and the `neon-env` binary is unaffected.

- 4497de8: Refreshed `--help` text for project, branch, endpoint, and database flags from the current Neon OpenAPI spec. Several descriptions that rendered as empty now have text, and the scale-to-zero, history-retention, and provisioner flags describe their plan limits.
- Updated dependencies [3cb16e1]
- Updated dependencies [4497de8]
- Updated dependencies [35299c4]
  - @neon/config-runtime@1.0.0
  - @neon/sdk@2.0.0
  - @neon/config@1.0.0

## 2.47.0

### Minor Changes

- 6f8ba4d: `neon env pull` now pulls the AI Gateway variables (`NEON_AI_GATEWAY_TOKEN`, `NEON_AI_GATEWAY_BASE_URL`) when the working directory has no `neon.ts`, so a bare pull writes everything the branch can give you. A `neon.ts` still decides on its own, and the pull bundled into `link` / `checkout` / `config apply` is unchanged.

  New `--service` flag scopes a pull to `postgres`, `auth`, `data-api`, `object-storage`, and/or `ai-gateway`, overriding `neon.ts`. A scoped pull writes and prunes only within the services you name, so `neon env pull -s ai-gateway` leaves your `DATABASE_URL` alone.

  `neon dev` resolves the same set by the same rules, so a function running locally gets what the deployed runtime would inject — including the AI Gateway on a branch with no `neon.ts`. It also reads your `.env` / `.env.local` now to reuse the branch credential behind the AI Gateway and object storage, instead of minting one on every start.

  Every services flag in the CLI now shares one vocabulary and one syntax: `-s`, `--service` and `--services` are interchangeable, values can be repeated or comma-separated, and a service is spelled the same way on every command. That renames `neon config init --services storage` to `object-storage`; the old spelling still works and warns.

  `fetchEnvReusingSecrets` (`@neon/env/runtime`) takes a new `revokeSuperseded` option. It defaults to `true`, the existing behaviour. Pass `false` when the call resolves only part of what a branch has: object storage and the AI Gateway share one credential, so revoking the one your persisted secrets name can break a service the call is not rewriting. The credential it then leaves live is reported as `credential.superseded`, the counterpart to the existing `credential.revoked`.

### Patch Changes

- 47e6728: Install the config packages with the package manager the project actually uses

  `neon config init` (and the `neon link` prompt that runs it) picked a package manager from `npm_config_user_agent` alone, which is empty for a globally installed `neon`. It then fell back to the first manager on `PATH`, effectively always npm — so setting up a pnpm, yarn, or bun project shelled out to `npm install`. In a pnpm project that fails outright: npm's dependency resolver chokes on pnpm's symlinked `node_modules` with `Cannot read properties of null (reading 'matches')`. The install leaves a `neon.ts` whose `@neon/config/v1` import can't resolve, so the env pull that follows fails too.

  `resolvePackageManager` now reads the project's lockfile first, from the target directory and its parents up to the repo root — so a package in a monorepo finds the root lockfile, while a stray lockfile above the repository is ignored. A project with no lockfile falls back to the previous behaviour unchanged.

- Updated dependencies [6f8ba4d]
  - @neon/env@0.15.0

## 2.46.0

### Minor Changes

- ecd588f: `neon-init` is deprecated; its whole flow now lives in `neon init`

  `neon-init` was a second CLI shipping the setup flow that `neon init` already exposed — `neon`
  depended on it, imported five functions from it, and forwarded every command to it. Two
  published packages, two release dispatches, and two versions that could drift, for one command.

  The code moves into `packages/cli/src/init/` and the package is gone. `neon init` behaves as
  before: same phases, same `--data` step routing, same prompts, and it still reaches Neon by
  shelling out to `npx -y neon`.

  **The command is `npx neon init`.** `neon-init` is deprecated and gets no further releases;
  there is no alias package, because it was a CLI rather than a library and the command that
  replaces it is on a CLI its users already have. The `neon-init/bootstrap` subpath is gone too;
  that core is now internal to `neon`, and `neon bootstrap` is its supported surface.

  Two things about `neon init --agent` change, because deleting the standalone binary made it the
  only agent entry point and it was the weaker of the two:

  - **The JSON response goes to stdout, unprefixed.** It was written through the CLI's logger,
    which prefixes every line with `INFO: ` and writes to stderr — a diagnostic channel, for a
    payload agents are told to parse.
  - **A failure is JSON as well**, `{"success": false, "error": "…"}` on stdout with exit 1.
    Every error was previously swallowed by a bare `catch {}`: an agent got exit 1, empty stdout,
    and no way to tell a bad `--data` payload from a network failure. Without `--agent` the same
    error is one `ERROR: …` line on stderr.

  A damaged credentials file is the one failure that still reports on stderr under `--agent`: the
  auth middleware reads credentials before `init`'s skip in `ensureAuth`, so it fails before the
  command runs. It names the file and the repair either way.

### Patch Changes

- 4b9fd02: Emit `neon` instead of the removed `neonctl` binary name in help text, error hints, and `--agent` command templates, so suggested commands are runnable. When invoked via the `neonctl` compat package the commands still read `neonctl`.
- Updated dependencies [4b9fd02]
  - @neon/env@0.14.1
  - @neon/config@0.14.1
  - @neon/config-runtime@0.12.5

## 2.45.0

### Minor Changes

- f549c10: Fix WebSockets under `neon dev`. The dev server registered no `'upgrade'` listener, so
  Node handed a WebSocket handshake to the ordinary request handler and answered `200 OK` on
  a connection the client expected to be a `101` — a function's `upgrade` export was never
  called, and the failure looked like success.

  The dev server now handles upgrades the way the deployed runtime does: the existing
  `export function upgrade(req, socket, head)` shape works locally for the first time, and
  `upgradeWebSocket()` from `@neon/functions` works too, with the same precedence (a legacy
  `upgrade` export wins) and the same clean `501` for a function that serves no WebSockets.

### Patch Changes

- 304bc8f: Fix WebSocket serving under `neon dev`.

  - A function can now refuse a handshake by returning an ordinary `Response`. A `401`,
    `403` or `404` returned from `fetch` is relayed to the client with its status, headers
    and body intact, instead of being replaced by `501 websocket not supported by this
function`. Refusing an unauthenticated connection is the normal case for a WebSocket
    endpoint and there was previously no way to express it.
  - `CloseEvent` is only a Node global from v23, and this package supports Node >= 20.19,
    so every close path threw `ReferenceError: CloseEvent is not defined` on Node 20 and 22. It is now shimmed, alongside the existing `ErrorEvent` shim.
  - A malformed handshake is answered as the client error it is: an unsupported
    `Sec-WebSocket-Version` gets `426` with `Sec-WebSocket-Version: 13`, a
    `Sec-WebSocket-Key` that is not a base64-encoded 16-byte value gets `400`, and a
    non-`GET` handshake gets `405`. Previously all three reached the handler, threw, and
    were reported as `502 handler error`.
  - A flood of empty continuation frames no longer grows the reassembly buffer without
    bound; they add no bytes, so the byte ceiling never stopped them.
  - When the peer never answers a close, the close event now reports `1006` rather than
    the code this side sent.

## 2.44.0

### Minor Changes

- aa31410: `neon profile create`, including API-key profiles, and an explicit `--profile` is no longer ignored

  Profiles could only hold an OAuth session, so the accounts that most need one — an agent, a
  shared machine, CI — could not use them. Worse, any API key voided the selection without saying
  so: `ensureAuth` returned as soon as `--api-key` or `NEON_API_KEY` was set, before the profile
  was resolved, so `neon --profile work …` ran as whoever the ambient key belonged to and reported
  nothing.

  ```bash
  neon profile create work                                 # sign in with the browser, like `neon auth`
  neon profile create work --api-key "$KEY"                # store a key you already have
  echo "$KEY" | neon profile create work --api-key -        # or pipe it, keeping it out of argv
  neon profile create ci --mint --org-id org-abc-123        # sign in once, keep only a minted org key
  neon profile create ci --mint --project-id proj-1         # or one scoped to a single project
  neon profile rotate-key ci                                # mint a replacement at the same scope
  neon --profile ci projects list                           # no browser, ever
  ```

  **A profile holds one kind of credential, never both.** `type` in the credentials file states
  which, and nothing is carried over when a profile is replaced. `profiles.json` is unchanged: a
  profile is still one name and one pointer, and `credentials` stays required because an entry
  without it makes 2.41 and 2.42 throw `ERR_INVALID_ARG_TYPE` from `resolveEntryPath`.

  `--mint` is the flow worth knowing: one browser sign-in, a key minted with that session, only the
  key stored, and the session signed back out — so afterwards nothing about the profile can open a
  browser. `--org-id` and `--project-id` narrow what it can reach, the same way they do on
  `neon api-keys create`, and the scope is recorded so `rotate-key` mints its replacement at the
  same one rather than quietly widening it. Every key is verified before being stored, and only a
  real API key is accepted; an OAuth access token would authenticate and then expire with nothing
  to refresh it.

  `profile list` gains `Auth` and `Scope` columns, and `SignedIn` becomes `File`, reporting `ok`,
  `invalid` or `missing`. A file existing never proved a credential valid, and for a key there is
  no session to be in — the column now names what was actually checked.

  **Precedence now follows one rule: an explicit flag beats an environment variable.** `--profile`
  wins over `NEON_API_KEY`, `--api-key` wins over `NEON_PROFILE`, passing both flags fails instead
  of picking a winner, and two ambient sources still resolve to the key — so a pipeline injecting
  `NEON_API_KEY` is unaffected — but the disregarded profile is named on stderr.

  This is a behaviour change: `neon --profile x` in an environment that exports `NEON_API_KEY` now
  resolves the profile, and fails with `Unknown profile "x"` when there is no such profile, where
  before the ambient key made it appear to work.

  Fixed alongside it, all in the same area:

  - A 401 no longer deletes the wrong account's credentials. The handler had only the config
    directory, so a rejected token on a `--profile`-selected account cleared whatever `DEFAULT`
    pointed at. It now acts on the exact file that failed, and only when the CLI created it — a
    profile may point at an adopted path that `profile remove` already refuses to delete. It never
    deletes an API key: there is nothing to refresh, so deleting it would destroy the only copy.
  - Analytics attributed every `--profile` command to the default account, because it read
    `DEFAULT`'s credentials regardless of what the invocation authenticated with.
  - `neon bootstrap` passed the resolved key to the `neon link` it re-executes, putting a secret in
    the child's process list — and `runCommand` prints the whole argument list when a command
    fails, so a failed link logged it too. It now forwards `--profile` and `--config-dir` (the
    latter having never been forwarded at all), and an explicit key travels in the environment.
  - `neon init` refuses profile selection instead of ignoring it, for `NEON_PROFILE` as well as
    `--profile`. It delegates auth to `neon-init`, which reads the default credentials directly, so
    honouring it is not possible yet — and running as the default account is worse than refusing
    when naming an account is the whole job of the thing being ignored.
  - `@neon/env` and `neon-init` read the stored credential's `type`, so a key-backed account is no
    longer reported as having no credentials at all.
  - `profile remove` revokes an API key it minted, and says the key is still live when it cannot.
    It confirms first, and refuses rather than prompting when stdin is not a terminal — guarded on
    CI alone, a piped stdin either waited for input that never arrived or exited **0** having
    removed nothing. Declining the prompt now exits non-zero, because nothing was removed.
  - `create --force` says what it is about to revoke. Replacing a profile has always retired the
    credential it held, so a key minted here stops working wherever else it was pasted; the message
    described a local replacement and left the irreversible half to be discovered.
  - `--api-key` is refused on `profile list`, `rotate-key` and `remove` instead of being accepted
    and ignored. It is a global option, so `.strict()` cannot see it, and `remove --api-key …`
    reported a revoke failure against a credential the user had not passed.
  - Credentials and `profiles.json` are written through a temporary file and a rename.
    `writeFileSync`'s `mode` applies only when it creates a file, so an existing credentials file
    kept whatever permissions it already had — one created `0700` by a release before `0600` became
    the default stayed `0700` indefinitely. Every write now lands owner-only on a fresh inode.
  - `readCredentials` treats only a missing file as "no credentials". A permission or I/O error used
    to look identical to absence, so it would start a browser login that overwrote a credential the
    CLI simply could not read. `@neon/env` and `neon-init` now agree: a damaged credentials file is
    an error naming the file and the repair, where they previously reported "not signed in" and, in
    `neon-init`'s case, offered a browser sign-in that would overwrite it. `neon-init` also reports
    a failure in the shape the caller asked for: under `--json` an error is now a JSON object with
    a non-zero exit, where anything thrown used to print the help screen and a stack trace.
  - **A malformed credentials file no longer echoes its own contents.** `JSON.parse` quotes a window
    of the input around a syntax error, so a truncated credentials file produced
    `Unexpected token 'a', ..."api_key":napi_SUPERS"... is not valid JSON` — printed by
    `profile list` and by every failed authentication. Diagnostics now name the file and nothing
    from inside it.
  - A file declaring `"type": "api_key"` without a key is reported as invalid rather than as a
    working key profile, and no revocation is attempted for it. `list` showed it as usable, and
    `remove` sent an empty credential to the revoke endpoint and reported the failure as if the key
    might still be live.
  - A malformed `profiles.json` is never rewritten, and nothing that acts on a named profile runs
    before it is checked. It was treated as absent, so `profile create` rebuilt it from a single
    `DEFAULT` entry and discarded every named profile in it, and — because
    `credentials.<name>.json` is only a convention, with the entry that confirms whose file it is
    being the unreadable part — `create` could overwrite that file and revoke the key it held, and
    `neon auth --profile` could sign in over it, before refusing. `DEFAULT` is unaffected, so the
    ordinary sign-in that repairs the situation still works, and entry names and paths are
    validated as they are read.

  **All three CLIs read credentials the same way now.** The credential, profile and config-path
  code moved to `shared/cli-core`, which `neon`, `@neon/env` and `neon-init` each compile into
  their own build — it is copied into `src/_shared` before they compile, so the code ships inside
  every `dist` and nothing new appears on the registry. **`@neon/config/paths` is removed.** It only ever
  existed because implementor-only code had nowhere else to live: it was never documented in the
  package's README, and nothing outside this repo imported it. The resolution it exposed now
  reaches each CLI by being compiled into it, so a policy-facing package no longer carries
  filesystem and environment reads. `@neon/config` and `@neon/config/v1` are unchanged.

  The point of it is that the three stop disagreeing. `neon-env` gains `--profile` and honours
  `NEON_PROFILE`, so `neon --profile dbx env` and `neon-env` can no longer resolve different
  accounts; and `neon-init` reads the stored credential through the same reader, so an account
  signed in with an API key is no longer treated as not signed in and sent to a browser.

### Patch Changes

- Updated dependencies [aa31410]
  - @neon/env@0.14.0
  - neon-init@0.20.7
  - @neon/config@0.14.0
  - @neon/config-runtime@0.12.4

## 2.43.0

### Minor Changes

- 48b274f: Add `neon api-keys`, including project-scoped keys

  The CLI exposed no API-key management at all, so the only way to mint one was the console or a hand-rolled `neon api /organizations/{id}/api_keys -X POST`. All six endpoints are now covered:

  ```bash
  neon api-keys list                                        # your account's keys
  neon api-keys list --org-id org-…                         # an organization's, with scope shown

  neon api-keys create --name ci                            # account key
  neon api-keys create --name ci    --org-id org-…          # organization key
  neon api-keys create --name agent --project-id frosty-…   # can access only that project

  neon api-keys revoke <id> [--org-id org-…]
  ```

  **Project-scoped keys are the reason this matters.** A key created with `--project-id` cannot create projects, cannot mint API keys, and cannot see any other project — other projects return "not found" rather than a permission error, so it isn't even an existence oracle. It is not read-only — inside that project it can do anything the API allows, including deleting it. What it bounds is reach, which is what lets you hand it to an agent or a CI job without handing over your account (link the directory as yourself first; a scoped key cannot list projects to pick one):

  ```bash
  neon link --project-id frosty-…       # once, as yourself
  NEON_API_KEY=napi_… neon deploy       # then the agent, reaching only that project
  ```

  `--org-id` and `--project-id` are mutually exclusive: a project-scoped key is already an organization key, and its organization is looked up from the project rather than chosen separately. With neither flag you get an account key.

  `api-keys` is deliberately exempt from `.neon` context enrichment. Every other project command fills `--project-id` from the linked directory, which here would mean `api-keys create --name ci` silently producing a key scoped to whatever project is checked out instead of the account key requested. How far a credential reaches comes only from a flag you typed.

  `neon api-keys list --org-id` shows which keys are scoped and to what, reading `(all projects)` for keys that are not narrowed, alongside `last_used_at` and `last_used_from_addr` — the fields you need to spot a key worth revoking.

### Patch Changes

- 48b274f: Make `profiles` the primary spelling of the profile command group

  `profile` was primary with `profiles` as the alias, which is backwards from every other group — `projects`/`project`, `branches`/`branch`, `databases`/`database`. Both spellings continue to work.

  The group first appears in an unreleased version, so nothing depends on the old ordering.

- 7cbeead: Report a request timeout as a timeout, not as a broken internet connection.

  When the Neon API accepted a connection and then didn't answer within the 60s request
  timeout, the CLI printed:

  > Could not reach the Neon API. Please check your internet connection and try again.

  The connection was fine and the request had reached the server, so the one thing the
  message told the user to check was the one thing that was not wrong.

  The timeout is raised inside the CLI's own `fetch` wrapper, so by the time it is
  classified `@neon/sdk` has wrapped it as a `NeonNetworkError` — and the check looked only
  at the top-level error's `name`, which is `NeonNetworkError` on every SDK path. The
  timeout therefore fell through to the connectivity branch, whose message pattern matched
  the SDK's own `Network error: …` text. A timeout is now raised as a CLI-owned error type
  and recognised through the `cause` chain, so it reports `ECONNABORTED` and "Request timed
  out" as intended.

  `getApiClient` also accepts `requestTimeoutMs`, defaulting to the same 60s, which is what
  makes the behaviour testable against a server that never responds. It is validated when
  the client is built: without that, `-1`, `NaN`, `Infinity`, fractions and values above
  `4294967295` throw from inside the fetch wrapper and come back as the same misleading
  connectivity error, while `0` and the band from `2147483648` to `4294967295` are accepted
  and make every request time out at once.

- Updated dependencies [4fb2ea4]
- Updated dependencies [c8e1e74]
  - @neon/sdk@1.5.0
  - @neon/config@0.13.2
  - @neon/config-runtime@0.12.3
  - @neon/env@0.13.3

## 2.42.0

### Minor Changes

- 6648f8c: `neon config init --from-branch` seeds `neon.ts` from a branch's live Neon state instead of asking which services to declare. It uses the branch pinned in `.neon`, `--branch <name|id>`, or the project's default branch, and declares what the branch actually reports: Neon Auth, the Data API, and object-storage buckets with their access levels, plus the branch's compute settings in the policy closure.

  Three things it cannot declare are surfaced rather than guessed: deployed functions are listed as a commented-out block (the branch has no local `source` path), the AI Gateway is mentioned in a header comment (a branch has no readable enabled state for it), and a `protected` branch is reported as a comment instead of a policy field. `--from-branch` conflicts with `--services`, and it is the only mode of `config init` that calls the Neon API.

### Patch Changes

- Updated dependencies [923ebbb]
  - @neon/sdk@1.4.1
  - @neon/config@0.13.1
  - @neon/config-runtime@0.12.2
  - @neon/env@0.13.2

## 2.41.0

### Minor Changes

- 4b37fc8: Add `neon profile`, and move the config directory to `~/.config/neon`

  **Profiles.** The CLI could only hold one Neon account, so anyone with two built their own
  workaround out of `--config-dir` and shell aliases. A profile is now just a pointer to a
  credentials file:

  ```bash
  neon auth --profile work     # create or re-authenticate
  neon profile list            # names, accounts, and where each one's credentials live
  neon profile remove work     # revoke the token, delete the file, drop the entry
  neon deploy --profile work   # or NEON_PROFILE=work
  ```

  Selection is per invocation — `--profile`, else `NEON_PROFILE`, else `DEFAULT` — so there is
  no stored "active profile" to disagree with what you typed.

  `DEFAULT` **is** `credentials.json`, not a copy of it, and `profiles.json` is only created
  once a second profile exists. An install with one account is unchanged, on disk and in
  behaviour, and there is no migration step.

  `neon profile remove` revokes the refresh token at the authorization server rather than only
  deleting the file, and it deletes a credentials file only if the CLI created it — a profile
  pointing at a directory you already had is unlinked and left alone, and says so.

  **Config directory.** New installs use `$XDG_CONFIG_HOME/neon`, else `~/.config/neon`. An
  existing `neonctl` directory is still read, **in place** — nothing is moved, copied, or
  deleted, so no second copy of a credential can go stale behind you. An explicitly chosen
  directory (`--config-dir`, `NEON_CONFIG_DIR`, `NEONCTL_CONFIG_DIR`) is exact and never falls
  back.

  This also fixes three readers that disagreed about where the directory was: `neon` honoured
  `XDG_CONFIG_HOME` but not `NEONCTL_CONFIG_DIR`, `neon-env` honoured the env var but not XDG,
  and `neon-init` hardcoded `~/.config/neonctl`. With `XDG_CONFIG_HOME` set, the CLI wrote
  credentials somewhere the other two never looked. `@neon/config/paths` is now the single
  implementation; `neon-init` matches it inline rather than taking on the dependency.

  Credentials files are now written `0600` instead of `0700` — a credential needs read and
  write, never execute.

### Patch Changes

- Updated dependencies [4b37fc8]
  - @neon/config@0.13.0
  - @neon/env@0.13.1
  - neon-init@0.20.6
  - @neon/config-runtime@0.12.1

## 2.40.0

### Minor Changes

- a47cf06: `neon config init` now asks which Neon services the scaffolded `neon.ts` should declare — Managed Better Auth, Functions, Object Storage, AI Gateway — and writes them into the policy. Selecting Functions also scaffolds the `hello.ts` handler the declared function points at.

  `--services auth,functions,storage,ai-gateway` picks them without a prompt, `--services none` scaffolds the bare starter policy, and a run with no TTY (CI, an agent) keeps writing exactly the file it wrote before.

## 2.39.1

### Patch Changes

- Updated dependencies [3ade88e]
  - @neon/config@0.12.0
  - @neon/config-runtime@0.12.0
  - @neon/env@0.13.0

## 2.39.0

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
  - @neon/config-runtime@0.11.0
  - @neon/env@0.12.2
  - neon-init@0.20.5

## 2.38.5

### Patch Changes

- Updated dependencies [fac9ab2]
  - neon-init@0.20.4

## 2.38.4

### Patch Changes

- cea030f: `neon --help` no longer prints the value of `NEON_API_KEY`.

  The global `--api-key` option took its yargs `default` from `process.env.NEON_API_KEY`, and yargs renders an option's default into every help screen it produces. With the variable exported — the normal setup in CI and in any shell that sources a `.env` — the key was printed verbatim on `neon --help` and on every subcommand's `--help`, so it reached CI logs, terminal recordings, and pasted bug reports:

  ```
  --api-key
  └────────────────>  API key [string] [default: "napi_1a2b3c…"]
  ```

  Help now names the variable instead of its value:

  ```
  --api-key
  └────────────────>  API key [string] [default: NEON_API_KEY]
  ```

  Resolution is unchanged: `--api-key` wins, `NEON_API_KEY` is used when the flag is absent, and stored credentials are used when neither is set. The environment lookup moved out of the option default into a middleware that runs after help has been rendered.

## 2.38.3

### Patch Changes

- Updated dependencies [630f102]
  - @neon/sdk@1.4.0
  - @neon/config@0.10.1
  - @neon/config-runtime@0.10.1
  - @neon/env@0.12.1

## 2.38.2

### Patch Changes

- 4ae4e1a: `neon env pull` now verifies branch credential secrets instead of trusting whatever is on disk, and `fetchEnv` becomes a pure fetch.

  Object storage and AI Gateway secrets are returned once at mint time, so resolving a branch's env reused the persisted copy rather than minting a credential per call. That reuse was presence-based, so a `.env.example` placeholder counted as a real secret: copying one and running `neonctl env pull` left the placeholders in place, reported as pulled, and produced a `.env` that did not work.

  **`fetchEnv` no longer reads any env source.** The `env` option is gone; it returns exactly what the Neon API reports, and mints a credential only when a credential-backed var is requested. It gains a `keys` filter — the same typesafe, autocompleting selection `parseEnv` accepts — and the filter skips work, not just result fields: leave out `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `NEON_AI_GATEWAY_TOKEN` and no credential is minted at all. `NEON_BRANCH` is now a selectable key. `toEntries` accepts a filtered result.

  **New `@neon/env/runtime` entry point**, holding `fetchEnvReusingSecrets(config, { projectId, branch, env })`. It owns everything stateful, outside `fetchEnv`: it verifies the persisted secrets against the branch's live credentials, keeps them only when they name one that still exists, is not revoked or expired, and carries every needed scope, and otherwise mints a replacement and revokes what it superseded. Returns `{ vars, credential }` — no callback. This needs no local bookkeeping, because `AWS_ACCESS_KEY_ID` is the credential's token id and the AI Gateway token embeds its short id, so the persisted secrets already name the credential that issued them.

  The subpath keeps the root export pure: an app or build script importing `@neon/env` is offered `fetchEnv` / `parseEnv` / `toEntries` and nothing that reads an env source or mutates credentials. Same split as `@neon/config` vs `@neon/config-runtime`.

  `neon env pull`, `neon dev`, and `neon-env run` / `export` all go through the wrapper, so all three now verify rather than trust. `env pull` reports re-issued credentials by name so you know which values changed. Also: `fetchEnv` reads a branch's storage settings before minting, so a policy declaring buckets on a branch without storage fails without having spent a credential.

- Updated dependencies [4ae4e1a]
  - @neon/env@0.12.0

## 2.38.1

### Patch Changes

- 2532f9e: Stop deleting stored credentials when a 401 comes from an API key. A rejected `--api-key` or `NEON_API_KEY` no longer signs you out of the account saved in your config directory, and reports the rejection instead of retrying. When the stored OAuth token is what was rejected, it is still cleared — but now from the directory named by `--config-dir` rather than always the default one.
- Updated dependencies [54ab231]
  - neon-init@0.20.3

## 2.38.0

### Minor Changes

- eda9d82: Make `neon` the package that carries the Neon CLI implementation, and turn `neonctl` into a lightweight compatibility package that depends on `neon` and runs its CLI entry point. `neonctl` keeps providing both the `neonctl` and `neon` commands, so installing it — including via Homebrew — behaves exactly as before, and now also downloads `neon`.

## 2.37.1

### Patch Changes

- 30d42c9: Update the post-sign-in page to the current official Neon logomark, with brand light/dark fills that follow the system color scheme.

## 2.37.0

### Minor Changes

- 57461c9: Apply a `neon.ts` policy as part of creating a branch, so a rejected setting can't leave a half-configured branch behind — and keep pulled dotenv files out of git.

  `createBranch` used to create the branch and then push the policy onto it, so a setting Neon rejected (a plan-gated compute value, an out-of-range autoscaling limit) failed _after_ the branch existed: the branch stayed behind, `.neon` was never pinned, no env was pulled, and re-running `neon checkout` silently accepted the half-configured branch because checkout never reconciles a branch that already exists. Everything the policy can express in the create call — `parent`, `ttl`, `protected`, and compute settings — now rides along on it, and Neon validates the request as a whole, so a rejected value fails with no branch created and the API's own error. `result.applied` still reports those settings, described exactly like the changes a push applies, so folding them into the creation doesn't make them disappear from the summary (`neon checkout` prints them as a `parent → main` / `ttl → …` / `computeSettings.autoscalingLimitMaxCu → 2` diff).

  Services — Neon Auth, the Data API, buckets, and functions — are provisioned against an existing branch id and have no create-time equivalent, so that window stays open. It is now typed: `createBranch` throws `PartialBranchCreateError` (exported from `@neon/config` with `branchId` / `branchName` / `reason`, plus an `isPartialBranchCreateError` guard), and `neon checkout` uses it to pin the branch and pull its env before failing with the cause and both recovery paths (`neon deploy --update-existing`, or delete and check out again for a policy keyed on `!branch.exists`).

  `neon env pull` — including the pull bundled into `link` / `checkout` / `deploy` — now adds a dotenv file it creates to `.gitignore`, the same way the `.neon` context file is handled, so a live `DATABASE_URL` isn't one `git add -A` from being committed. Nothing is appended when an existing pattern such as `.env*` or `*.local` already covers the file, and a dotenv file that already existed is left alone.

### Patch Changes

- Updated dependencies [57461c9]
  - @neon/config@0.10.0
  - @neon/config-runtime@0.10.0
  - @neon/env@0.11.8

## 2.36.2

### Patch Changes

- Updated dependencies [44a95e8]
  - @neon/env@0.11.7

## 2.36.1

### Patch Changes

- `neon snapshots schedule set` now only accepts the backup frequencies the API supports (`daily`, `weekly`, `monthly`).

  - The `--frequency` flag drops `hourly` / `yearly` from its choices.
  - The `--schedule <json>` path now validates each entry's `frequency` and errors on an unsupported value (e.g. `hourly`) instead of forwarding it to the API, closing the gap where invalid frequencies bypassed the flag-level check.
  - Regenerated `--pg-version` help text from the spec (documents the Postgres 19 rollout).

- Updated dependencies
  - @neon/sdk@1.3.0
  - @neon/config@0.9.6
  - @neon/config-runtime@0.9.7
  - @neon/env@0.11.6

## 2.36.0

### Minor Changes

- Add `neon inspect db` diagnostic commands to help investigate database health, sizes, and query statistics.

## 2.35.2

### Patch Changes

- d031275: Auto-pick Neon's default `neondb` database when a branch has more than one. Previously `fetchEnv` threw as soon as a branch had multiple databases, so `neonctl link` / `neonctl env pull` failed on a branch that had `neondb` alongside another database. It now uses `neondb` when present (or the sole database otherwise); a branch with several databases and no `neondb` still throws so the choice is never made randomly — rename one to `neondb` or keep a single database (or pass `databaseName` when calling `fetchEnv` directly).
- Updated dependencies [d031275]
  - @neon/env@0.11.5

## 2.35.1

### Patch Changes

- a89d6ca: Pull a branch's object-storage vars without a `neon.ts`. `pullConfig` now mirrors the branch's buckets into the resolvable config, so `neon dev` / `neon env pull` inject the S3-compatible `AWS_*` credentials for a branch that has a bucket even when there is no local `neon.ts` policy — matching how Neon Auth / the Data API already resolve from live branch state. Functions and the AI Gateway remain excluded (neither has branch-level state that can be faithfully read back).
- Updated dependencies [a89d6ca]
  - @neon/config-runtime@0.9.6

## 2.35.0

### Minor Changes

- f62419c: Add project PostgreSQL-version selection, protected branch creation, and confirmed logical-replication enablement.

### Patch Changes

- c7c8156: Prevent the CLI from hanging while looking up `.neon` context files at Windows drive and UNC roots.

## 2.34.1

### Patch Changes

- Updated dependencies [a8e4937]
  - @neon/sdk@1.2.0
  - @neon/config@0.9.5
  - @neon/config-runtime@0.9.5
  - @neon/env@0.11.4

## 2.34.0

### Minor Changes

- 21db0be: Add a `snapshots` command group (alias `snapshot`) for managing Neon snapshots from the CLI: `list`, `get`, `create` (from a branch head, timestamp, or LSN, with optional expiration), `update` (rename / set / clear expiration), `delete`, `restore` (to a new branch or onto an existing branch, with optional immediate `--finalize`), `finalize` (commit a previewed restore), and `schedule get` / `schedule set` for a branch's automatic snapshot (backup) schedule.

### Patch Changes

- 2fa3793: Include the CLI version and CI context in error analytics events so failures can be investigated and prioritized accurately.

## 2.33.2

### Patch Changes

- 6b415c7: Fix AI Gateway "reduced model set" notices to consider only models with
  `enabled: true` from `/v1/models`. The gateway lists the full catalog but marks
  models the account cannot serve yet as `enabled: false`; previously the notice
  checked every listed id and could miss accounts on a trimmed catalog.

## 2.33.1

### Patch Changes

- Updated dependencies [3abe4f7]
  - @neon/config@0.9.4
  - neon-init@0.20.2
  - @neon/config-runtime@0.9.4
  - @neon/env@0.11.3

## 2.33.0

### Minor Changes

- Surface AI Gateway plan and model-catalog limits in the `neon.ts` lifecycle and `env pull`. Enabling `preview.aiGateway` is credential-gated, but the gateway only serves on a paid plan, so `neon config apply` / `deploy` and `neon checkout` now refuse to provision it on the Free plan with a friendly upgrade message (org-scoped Console billing link), while `neon config plan` (dry run) and `neon env pull` only warn. On a paid plan, `neon env pull` checks the branch's `/v1/models` and, when the catalog is reduced, links the branch's Console AI Gateway page to request access to more models.

### Patch Changes

- Updated dependencies [22d5cdd]
  - neon-init@0.20.1
  - @neon/env@0.11.2
  - @neon/config@0.9.3
  - @neon/sdk@1.1.1
  - @neon/config-runtime@0.9.3

## 2.32.0

### Minor Changes

- fe98464: `neon config plan` / `apply` (and `deploy`) now render their output as a git-style diff instead of tables. Service changes (Neon Auth, Data API, buckets, functions) list as green `+` additions; branch setting changes (TTL, `protected`, compute) group under a `~ <branch>` header as sorted `field → value` lines. A bare `apply` that hits drift on settings already present remotely now prints those as a sorted before→after diff (`current → desired`, old in red / new in green) — matching the `neon diff` styling — before exiting non-zero with the `--update-existing` hint. Colors honor `--no-color` and non-TTY pipes; `--output json|yaml` is unchanged.
- 5cfbf6a: Add a top-level `neon diff [compare-branch]` command that prints a git-style schema diff between the branch you're on (pinned in `.neon`, or `--branch`) and another branch. Omitting the argument compares the current branch against its parent ("what did I change since branching?"). Supports `--database`/`--db` to scope to one database (all databases by default), `--output json|yaml` for a structured per-database result, and colorized `git diff`-style output (red `---` / green `+++` / cyan `@@`, honoring `--no-color` and non-TTY pipes). The summary goes to stderr and the diff body to stdout, so `neon diff main > changes.patch` captures just the diff. For history-aware comparisons (a branch against its own past state at a timestamp/LSN), continue to use `branches schema-diff`.

## 2.31.1

### Patch Changes

- Updated dependencies [dba7d3f]
  - @neon/sdk@1.1.0
  - @neon/config@0.9.2
  - @neon/config-runtime@0.9.2
  - @neon/env@0.11.1

## 2.31.0

### Minor Changes

- 3ad35b3: AI Gateway env is now exposed only under its Neon-branded vars. `preview.aiGateway` no longer emits the OpenAI SDK aliases `OPENAI_API_KEY` / `OPENAI_BASE_URL` — matching the deployed Functions runtime, which only injects `NEON_AI_GATEWAY_TOKEN` / `NEON_AI_GATEWAY_BASE_URL`.

  - `fetchEnv` / `parseEnv` / `toEntries` now read and write `NEON_AI_GATEWAY_TOKEN` and `NEON_AI_GATEWAY_BASE_URL`. `env.aiGateway.apiKey` maps to the token and `env.aiGateway.baseUrl` is now the **bare** gateway host (`https://<branch>-api.ai.<region>.…`, no `/ai-gateway/openai/v1` path) — clients like `@neon/ai-sdk-provider` append the dialect routes themselves.
  - `neonctl env pull` no longer writes `OPENAI_*`, and now owns/prunes the `NEON_AI_GATEWAY_*` vars.

  Migration: if you relied on the injected `OPENAI_API_KEY` / `OPENAI_BASE_URL`, read `NEON_AI_GATEWAY_TOKEN` / `NEON_AI_GATEWAY_BASE_URL` instead (or set your own `OPENAI_*` by hand — `env pull` leaves user-set vars untouched).

- 35b75b6: Bring the embedded `psql` up to PostgreSQL 19 parity. `\d`/`\dRp`/`\dRp+`/`\dRs+` now show the new PG 19 catalog columns — publication "All sequences" (`FOR ALL SEQUENCES`), the publication `EXCEPT` list (a table's "Excluded from publications" and a sequence's "Included in publications" footers), and subscription Server / Retain dead tuples / Max retention duration / Retention active / Receiver timeout. Adds `\pset display_true` / `\pset display_false` to customize how boolean values render. All version-gated, so older servers are unaffected.

### Patch Changes

- Updated dependencies [3ad35b3]
  - @neon/env@0.11.0

## 2.30.1

### Patch Changes

- d511ca4: Adapt the API layer to `@neon/sdk@1.0.0`'s unified raw contract: raw calls now resolve to
  `{ data, error }` with a typed `NeonError`, and the CLI unwraps the error body accordingly.
  No user-facing behavior change.
- Updated dependencies [9b2794e]
- Updated dependencies [d511ca4]
  - @neon/sdk@1.0.0
  - @neon/config@0.9.1
  - @neon/config-runtime@0.9.1
  - @neon/env@0.10.1

## 2.30.0

### Minor Changes

- Add `neon api <path>`, a passthrough command for calling any Neon API route directly from the CLI. It reuses your existing authentication, so requests are automatically authorized, and maps flags to the request: `-X/--method`, `-F/--field` (typed, dot-notation nested body), `-f/--raw-field`, `-d/--data` (`@file`/stdin/JSON), `-Q/--query`, `-H/--header`, and `-i/--include`. Run `neon api --list` to browse every available endpoint from the Neon OpenAPI spec. Because request mode calls the API directly, newly added or updated endpoints work immediately.

## 2.29.3

### Patch Changes

- Support Node.js >= 20.19 for the CLI. Bump `engines.node` from `>=20.18.1` to `>=20.19.0`
  (matching `chokidar@5`) and upgrade the pinned `neon-init` dependency to `0.20.0`, which now
  declares `engines.node: ">=20.19.0"` — this removes the `EBADENGINE`/`>=22` install warning that
  `neonctl` previously surfaced on Node 20 via the older `neon-init`.

## 2.29.2

### Patch Changes

- Lower the Node requirement from `>=22` back to `>=20.18.1` by pinning `undici` to `^7.28.0` (undici 8 requires Node 22.19+). undici is only used for `HTTP(S)_PROXY` support via `EnvHttpProxyAgent`, which is available in undici 7, so there is no behavioral change — this just restores Node 20 compatibility for the CLI.

## 2.29.1

### Patch Changes

- Updated dependencies [b78ced2]
  - @neon/env@0.9.0

## 2.29.0

### Minor Changes

- Add `neon config init`: scaffold a starter `neon.ts` policy and install the Neon config packages (`@neon/config` + `@neon/env`), detecting the project's package manager. Also offer it as the final step of an interactive `neon link` (then pull env so the local `.env` reflects the new policy).

## 2.28.0

### Minor Changes

- f13ce14: Add `neon status` and the `--current-branch` flag for `config status`.

  `neon status` is a top-level alias for `neon config status` (it mirrors all of its options and delegates to the same handler).

  `config status --current-branch` (also `neon status --current-branch`) prints only the branch pinned in the local `.neon` file with no network request, no login, and no analytics — cheap enough to drive a shell prompt (e.g. starship). It prints the branch name to stdout and exits 0; when no branch is pinned it prints nothing to stdout, writes a `neonctl checkout <branch>` hint to stderr, and exits non-zero (grep-style) so a prompt can guard on the command directly.

### Patch Changes

- Migrate neonctl off the deprecated axios-based `@neondatabase/api-client` to a fetch-native client over `@neon/sdk`. `axios` and `axios-debug-log` are removed; API failures now surface as a single `NeonApiError`; `HTTP(S)_PROXY` / `NO_PROXY` support is preserved (via undici) and the per-request timeout + 423 retry are unchanged. Also bumps the bundled `@neondatabase/config`, `@neondatabase/config-runtime`, and `@neondatabase/env` to 0.8.1 (the @neon/sdk-based releases). Requires Node >=22.

## 2.27.1

### Patch Changes

- 68a080f: Republish `neonctl` from the `neon-pkgs` monorepo (`packages/cli`). The CLI source has moved from `neondatabase/neonctl`; no functional changes.

## 2.27.0

### Moved into the monorepo

- Migrated the Neon CLI source from [`neondatabase/neonctl`](https://github.com/neondatabase/neonctl) into `neon-pkgs` as `packages/cli`. No functional changes — still published as `neonctl` with the `neonctl` and `neon` binaries.
