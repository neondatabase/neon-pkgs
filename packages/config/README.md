# @neon/config

Config-as-Code for Neon. A repo-local `neon.ts` exports a TypeScript policy function describing a branch's desired state. This package exposes **functions** to inspect, diff, and deploy that policy against the Neon API.

> No CLI commands ship here, and the package is **filesystem- and env-agnostic**: it never reads `.neon` files or `NEON_*` environment variables. You pass `projectId` and the target branch explicitly (resolve them in your CLI, e.g. neon). This package is functions only.

## Install

```bash
npm install @neon/config
```

> **Requirements:** Node.js >= 20.19.

A repository that only declares its services in `neon.ts`, such as one holding only Python
functions, doesn't need this package installed. When no `node_modules` at or above the
config's directory holds `@neon/config`, `loadConfigFromFile` serves the `@neon/config` and
`@neon/config/v1` imports from its own copy, which for the `neon` CLI is the one it ships. A
copy reachable only through `NODE_PATH` doesn't count. A project that has the package
installed keeps using its own copy.

## Define a policy

```ts
// neon.ts
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // Static: what *exists* on every branch. GA service toggles drive the typed env.
  auth: true,
  dataApi: true,
  functions: {
    hello: {
      name: "Hello",
      source: "./functions/hello.ts",
      customDomains: ["docs.example.com"], // default branch only
    },
  },
  triggers: {
    hourly: { type: "schedule", function: "hello", cron: "0 * * * *" },
  },
  // Dynamic: per-branch tuning only. Cannot add/remove services or functions.
  branch: (branch) => ({
    protected: branch.name === "main",
    ...(branch.name === "main" ? {} : { parent: "main", ttl: "7d" }),
  }),
});
```

A policy is split into a **static** existential set and a **dynamic** `branch` closure:

- **Static top-level** — `auth` / `dataApi` / `search` / `aiGateway` / `functions` (keyed by slug) / `buckets` (keyed by name) / `triggers` (keyed by name; each value names the function, and for `storage_object_created` the bucket, it binds). `aiGateway`, `functions`, and `buckets` still work under deprecated `preview`; `neon config apply` / `deploy` warn that those keys can be lifted. Because this is static, the secret set is known at the type level, so `parseEnv` / `fetchEnv` from `@neon/env` return an exact `NeonEnv`. Function source, env, and triggers apply on every branch. Omit a trigger's `enabled` to create it enabled and leave later changes to `neon triggers enable` / `disable`; set `enabled` to enforce that state on every apply. `customDomains` is default-branch-only ([details](#default-branch-only-fields)).
- **`branch` closure** — receives a **read-only descriptor** (`BranchTarget`) of the branch being evaluated (`name`, `id`, `exists`, `isDefault`, `isProtected`, `parentId`, `expiresAt`) and returns per-branch *tuning*: `parent`, `ttl`, `protected`, `postgres.computeSettings`, per-function `customDomains` (`functions` on the returned object, or deprecated `preview.functions`), and per-function `runtime`, which may only restate the function's own: a function's runtime is fixed on its definition. Function memory is fixed at `2048` MiB for now and is not user-configurable. It runs both against existing branches and during pre-create evaluation (`exists: false`). It **cannot** change which services or functions exist — that is what keeps the static secret set sound.

Service toggles accept `true` / `{}` / `{ enabled: true }` (enabled) and `false` / `{ enabled: false }` (disabled). Function slugs (record keys) must match `^[a-z0-9]{1,20}$`. If you omit a function's `name`, its display name defaults to its slug. This also applies to `preview.functions`.

### Default-branch-only fields

A hostname is globally unique, so a child checkout would 409 if it inherited the production list. `plan`, `apply`, and `neon checkout` apply a function's static `customDomains` only when the target is the project's default branch. Today that is the only field with this rule.

```ts
export default defineConfig({
  functions: {
    hello: {
      name: "Hello",
      source: "./functions/hello.ts",
      customDomains: ["docs.example.com"],
    },
  },
});
```

| Declaration | Default branch | Other branches |
| --- | --- | --- |
| Static `customDomains` omitted from the `branch` closure | Register the list | Skip the list; still deploy the function |
| `branch` closure sets `customDomains: ["preview.example.com"]` | Replace the static list | Register that list |
| `branch` closure sets `customDomains: []` | Register nothing | Register nothing |

`neon checkout preview` deploys `hello` and does not register `docs.example.com`. Give that branch its own hostname:

```ts
branch: (branch) =>
  branch.name === "preview"
    ? {
        functions: {
          hello: { customDomains: ["preview.example.com"] },
        },
      }
    : {},
```

Neither skipping the static list nor setting `[]` deletes a remote registration. Delete with `neon function domains delete`.

### Function custom domains (beta)

`customDomains` is a list of hostnames on a function. v1 supports functions only. Hostnames are unique across functions in the resolved policy (after the default-branch rule and any tuning merge). `plan` previews registrations and retargets; `apply` performs them. `apply` registers a hostname that is not on this branch, retargets one that already points at another function on this branch (`--update-existing` / `updateExisting: true`; DELETE then POST), and leaves omitted remotes alone.

Retarget waits for this apply's function deployment, then re-reads ownership before DELETE. If that read shows a different owner than the plan, apply stops without DELETE. DELETE is still unconditional on the hostname, so a move between that read and DELETE can remove someone else's registration. If POST fails after DELETE, the error reports both operations and tells you to inspect with `neon function domains list`.

DNS is yours: `plan` / `apply` print `CNAME <hostname> -> <cname_target>` when the hostname is registered to the declared function and the API returns a target. A blocking conflict does not print CNAME. Point the hostname at that target. An empty target means the region has no custom-domains front door.

A project that can deploy functions can still reject custom-domain list and register with HTTP 404 until custom domains are enabled for that project.

### Function env

Each `env` entry is a literal string or a declaration with `value` and `required`. A declaration's value is checked only when `neon deploy`, `neon dev`, or `parseEnv` needs it, so an unset `process.env` read never fails an import of `neon.ts`:

```ts
env: {
  STRIPE_SECRET_KEY: { value: process.env.STRIPE_SECRET_KEY, required: true },
  STRIPE_WEBHOOK_SECRET: { value: process.env.STRIPE_WEBHOOK_SECRET_LIVE, required: true },
  SENTRY_DSN: { value: process.env.SENTRY_DSN, required: "default-branch" },
  DISCORD_GUILD_ID: { value: process.env.DISCORD_GUILD_ID, required: false },
  ADMIN_TOKEN: { value: process.env.ADMIN_TOKEN, required: false, onUndefined: "skip" },
  SAMPLE_RATE: { value: process.env.SAMPLE_RATE ?? "1", required: true },
  LOG_LEVEL: "info",
},
```

| `required` | Unset deploying the default branch | Unset deploying another branch | Unset in `neon dev` | `parseEnv(config, slug).function` |
| --- | --- | --- | --- | --- |
| `true` | fails before any change | fails before any change | fails before any Function starts | `string` |
| `"default-branch"` | fails before any change | left out | runs without it | `string \| undefined` |
| `false` | left out | left out | runs without it | `string \| undefined` |

`neon checkout <name> --create` also deploys the Functions to the branch it creates. When a variable with `required: true` is unset, no `--env` is passed and no variable has its value from the environment, it creates the branch without the Functions and prints a warning.

An undefined or empty value (`KEY=` in a `.env` file) counts as unset. For a fallback, put it in `value`: `process.env.SAMPLE_RATE ?? "1"`.

`"default-branch"` means the project's default branch, the one Neon marks as default (`branch.isDefault` in the `branch` closure). It does not look at branch names or protection. A branch that `neon checkout --create` makes is never the default branch.

`onUndefined` sets what "left out" means for `required: false` or `"default-branch"`:

| `onUndefined` | Deploy with the value unset | `neon dev` with the value unset |
| --- | --- | --- |
| `"unset"` (default) | removes the variable from the Function, so the deployment matches `neon.ts` | removes it from the Function's environment |
| `"skip"` | leaves the deployed value as it is | leaves the inherited value as it is |

Use `"skip"` for a value set outside `neon.ts`, for example with `neon functions deploy <slug> --env KEY=VALUE`. A branch created from another starts with its parent's deployed Function env, so `"unset"` also removes a value the new branch inherited. Keys `neon.ts` does not declare are left as they are.

`type` sets how the deployed variable can be read. `"secret"`, the default and the type of every literal string, is write-only: the Neon API returns only its name. `"config"` is readable: the API returns its value, and `neon functions get <slug> --list-env-variables` prints it.

```ts
LOG_LEVEL: { value: process.env.LOG_LEVEL ?? "info", required: true, type: "config" },
```

Removing `type: "config"` makes the variable a secret on the next deploy. A deployed secret becomes config over two deploys: declare it `{ value: undefined, required: false }` and deploy, which removes it, then declare it with `type: "config"` and deploy again. A project without config variables rejects a deploy that declares one. `type` needs `@neon/config` 1.16.0 and the `neon` CLI 9.19.0 or later.

`parseEnv(config, slug)` reads each declared key from the Function's own environment, not `value`: inside a deployed Function, `value` refers to the environment the deploy read.

A literal string is uploaded as is. `process.env.X!` still works, but it is validated wherever `neon.ts` is imported: app code, `drizzle.config.ts`, and each deployed Function that calls `parseEnv(config, …)`. Each of those then needs every Function's secrets, so a deployed Function fails to load when another Function's secret is missing from its runtime. `{ value: process.env.X, required: true }` avoids that.

### Shipping a prebuilt directory (`bundler: "none"`)

esbuild is the default. A file `source` is the entry; a directory is searched for `index.ts`, then `index.js`, then `index.mjs`. Set `bundler: "none"` to zip `source` as-is instead — a directory whose root contains `index.mjs` or `index.js`, or a single file of that name:

```ts
export default defineConfig({
  functions: {
    mastra: {
      name: "Mastra server",
      source: ".mastra/output",
      bundler: "none",
    },
  },
});
```

`neon function deploy mastra --src .mastra/output --no-bundle` is the same switch without a `neon.ts`. TypeScript cannot be shipped unbundled.

### Shipping a dependency's files (`externalPackages`)

A function's `source` is bundled with esbuild at deploy time, and a package backed by a native `.node` binary cannot be bundled by anything: the binary is a compiled object the platform loads from a real path. `sharp` is the common case, and it does not even fail the build — it loads its binary through `createRequire`, which esbuild does not follow, so it bundles cleanly and then fails at invoke with `Could not load the "sharp" module`.

`externalPackages` is the deploy-time counterpart of Next.js's `serverExternalPackages`. Every entry is passed to esbuild's `external`, so the import survives into the bundle instead of being followed, and the package's own files are shipped into the archive beside the bundle so that import resolves:

```ts
export default defineConfig({
  functions: {
    resize: {
      name: "Resize",
      source: "./functions/resize.ts",
      externalPackages: ["sharp"],
    },
  },
});
```

Each declared package is installed for the Functions runtime target — **linux-arm64, glibc** — into a throwaway directory, traced for the files it actually reaches, and copied into the archive under `node_modules/` with its directory layout intact. The layout matters: a `.node` addon finds its sibling shared libraries relative to its own directory, so a flattened tree fails to load.

Your own `node_modules` is never read for those files or modified. Its binaries are built for your machine rather than the deploy target, and a cross-platform install does not survive your next plain `npm install`, so the target's packages are resolved fresh on each deploy.

Requirements, all checked at deploy time rather than left to fail at invoke:

- the package is installed in your project — the deploy stages the version you have, and refuses rather than guessing one
- the package publishes a linux-arm64 glibc build (`sharp` and most `@napi-rs/*` packages do; anything compiled from source at install time does not)
- `npm` is on `PATH`
- the archive stays within the deploy size limits — native binaries are large, so a couple of them is the practical ceiling

#### When the deploy warns about a package you did not declare

A deploy (and `neon dev`) reports a package it bundled that carries native code and is not in
`externalPackages`, because such a package deploys cleanly and then fails at invoke — `sharp`
produces no build error at all.

**The report is advisory and never fails a deploy.** It can only see that the package contains
compiled code, not whether your function reaches it. A package with a native accelerator behind
a working JavaScript fallback — `ws` with `bufferutil` installed is the common one — is reported
and is already correct; no change is needed.

Do not use `includeFiles: false` to silence it. That externalizes the package and ships nothing
for it, so an import that *is* reached then fails on every invoke.

#### Excluding a package's files

`includeFiles: false` externalizes an import without shipping anything for it. That is the escape hatch for a package that cannot be staged — no build for the runtime target, or too large — and that the function never actually reaches:

```ts
externalPackages: ["sharp", { name: "canvas", includeFiles: false }],
```

**An excluded package is not resolvable at runtime.** Nothing is shipped for it, so it throws `Cannot find module` if the function reaches it. It unblocks an import that is never evaluated; it does not make a dependency usable.

Entries are package names, optionally with a subpath (`pkg`, `@scope/pkg`, `pkg/sub`). A relative or absolute path is rejected at validation time. Files are staged per package, so a subpath narrows what esbuild leaves unresolved without narrowing what ships.

Under `neon dev` the list only keeps the package out of the bundle. Nothing is installed or copied, and it resolves from your own `node_modules` against your host architecture — which is what you want locally.

### Managed Better Auth

`auth: true` enables Managed Better Auth and leaves existing settings alone. To manage settings on each branch, declare them in `neon.ts`:

```ts
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  auth: {
    appName: "Example",
    emailAndPassword: { requireEmailVerification: true },
    emailVerification: { sendOnSignUp: true, autoSignInAfterVerification: true },
    trustedOrigins: ["https://app.example.org"],
    allowLocalhost: false,
    socialProviders: {
      google: true,
      github: {
        clientId: process.env.GITHUB_CLIENT_ID,
        clientSecret: process.env.GITHUB_CLIENT_SECRET,
      },
    },
    emailProvider: {
      host: process.env.SMTP_HOST,
      port: 587,
      username: process.env.SMTP_USERNAME,
      password: process.env.SMTP_PASSWORD,
      senderEmail: "auth@example.org",
      senderName: "Example",
    },
    plugins: {
      emailOTP: { overrideDefaultEmailVerification: true },
      magicLink: { expiresIn: 600 },
      phoneNumber: { expiresIn: 300 },
      organization: { creatorRole: "admin", sendInvitationEmail: true },
      mcp: {
        enabled: true,
        loginPage: "https://app.example.org/login",
        consentPage: "https://app.example.org/consent",
        resources: ["https://app.example.org/api"],
        resource: "https://app.example.org/mcp",
        allowDynamicClientRegistration: false,
      },
      cimd: true,
    },
    webhooks: { url: "https://app.example.org/hooks/auth", events: ["user.created", "send.otp"], timeoutSeconds: 5 },
    logsExport: true,
  },
});
```

`neon deploy` applies settings when it enables Auth. On an existing integration, review `neon config plan` and confirm the changes or pass `--update-existing`. Settings require the `better_auth` provider. Omitted fields keep their live values. Each list replaces the one on the branch, so include every origin you want to keep in `trustedOrigins`.

Run only one first deploy per branch. When the Data API provisions Auth, a concurrent deploy can mistake another deploy's settings for defaults and overwrite them without confirmation.

Use Better Auth option names. Declare plugins by name instead of calling plugin functions:

- `plugins.emailOTP.overrideDefaultEmailVerification` selects a one-time code (`true`) or a verification link (`false`). Links require SMTP. To switch from links to shared email, set this option to `true` alongside `emailProvider: "shared"`.
- `magicLink`, `phoneNumber`, `organization`, and `oauthProvider` accept `true`, `false`, or an object that enables the plugin unless you set `enabled: false`.
- `expiresIn` is in seconds: 300 to 86,400 in multiples of 60 for `magicLink`, 60 to 600 for `phoneNumber`.
- Choose either `plugins.oauthProvider` or `plugins.mcp`. Both accept `enabled`, `loginPage`, `consentPage`, and `resources` (an array of URL strings). Include both page origins in `trustedOrigins`. `mcp` also requires `resource` and accepts `allowDynamicClientRegistration`. Set `plugins.cimd` to `true` or `false` alongside `plugins.mcp` to control client ID metadata documents. Child branches skip these root-only settings and report a notice.

Neon manages email delivery, so `plugins.organization.sendInvitationEmail` is a boolean in place of Better Auth's callback. Neon also adds `allowLocalhost`, `logsExport`, `emailProvider`, and `webhooks`. Use `emailProvider: "shared"` to restore Neon's email server or `webhooks: false` to stop delivery. `webhooks.timeoutSeconds` accepts 1 to 10 seconds. Neon supports `allowDynamicClientRegistration` only for an MCP resource.

Only `google: true` selects shared credentials. To use your own, set `clientId` and `clientSecret` for `google`, `github`, `microsoft`, `apple`, `discord`, or `vercel`. Microsoft accepts `tenantId`. For Apple, Neon needs `teamId`, `keyId`, and the PEM contents of the `.p8` private key as `clientSecret` because Neon generates the JWT. To remove a provider, use `socialProviders: { github: { enabled: false } }`.

You can import the policy before setting credentials. Supply them in the environment or with `neon deploy --env <file>` before deployment. Neon masks OAuth secrets and may hide the SMTP password. To rotate a hidden value, pass `--update-existing` explicitly. This resends all declared hidden credentials, even when other settings match. `--yes` alone approves visible changes without forcing rotation.

By default, `pullConfig` and `inspect` return `auth: true` when Auth is enabled. Pass [`authSettings: true`](../config-runtime/README.md#managed-better-auth) to include the settings Neon can return without credentials.

### Data API

`dataApi` accepts the same boolean/toggle forms **or** an object that selects the auth provider and reusable runtime `settings`:

```ts
export default defineConfig({
  auth: true, // required when the Data API verifies Neon Auth tokens
  dataApi: {
    // "neon" (default) verifies Neon Auth tokens; "external" verifies a third-party IdP.
    authProvider: "neon",
    settings: {
      dbSchemas: ["public", "api"],
      dbMaxRows: 1000,
      // dbAnonRole, dbExtraSearchPath, jwtRoleClaimKey, jwtCacheMaxLifetime,
      // openapiMode ("ignore-privileges" | "disabled"), serverCorsAllowedOrigins,
      // serverTimingEnabled — all optional, camelCase mirrors of the Neon API.
    },
  },
});
```

```ts
// External IdP (Clerk / Stytch / Auth0 / …): you provide the JWKS wiring, and no Neon Auth is required.
export default defineConfig({
  dataApi: {
    authProvider: "external",
    jwksUrl: "https://your-idp.example.com/.well-known/jwks.json",
    providerName: "Clerk", // optional label
    jwtAudience: "my-api", // optional; only *rejects* tokens with a different `aud`
    settings: { dbSchemas: ["public"] },
  },
});
```

Two invariants are enforced **both** at author time (TypeScript) and at runtime (zod):

- **`authProvider: "neon"` requires Neon Auth.** A Neon-verified Data API needs `auth` enabled on the same branch (so the tokens it verifies exist). `jwksUrl` / `providerName` / `jwtAudience` are forbidden on this variant — Neon supplies them.
- **`authProvider: "external"`** is where `jwksUrl` / `providerName` / `jwtAudience` live, and it does **not** require Neon Auth.

The auth wiring (`authProvider`, `jwksUrl`, …) is set when the Data API is first **enabled** and is immutable afterwards. The runtime `settings` are reconcilable: changing them is treated as an **update** and requires `updateExisting: true` (`apply`) / `--update-existing` (CLI), like compute/TTL/`protected` drift.

Because the provider cannot change, `neon init --services data-api` and `config pull` declare what the live Data API has rather than assuming Neon Auth: when the linked branch's Data API verifies an external IdP (or the API does not say and Neon Auth is off on the branch), they write `dataApi: { authProvider: "external", … }` with whatever wiring the API reports and leave `auth` alone. Otherwise they write `dataApi: true` with `auth: true`.

### Lakebase Search (`search`)

`search: true` installs Lakebase Search on the branch: the `lakebase_vector` extension (which brings `pgvector` with it) and `lakebase_text`, for `lakebase_ann` vector indexes and `lakebase_bm25` full-text indexes.

```ts
export default defineConfig({
  search: true,
});
```

- `apply` runs `CREATE EXTENSION IF NOT EXISTS ... CASCADE` as the database owner, in the branch's only database, else in `neondb`. A branch with several databases and none named `neondb` is refused.
- A branch created from one that has the extensions already has them, so `neon checkout --create` has nothing to install.
- `search: false` runs `DROP EXTENSION` for both, which is an override (`updateExisting`, `--update-existing`, or `confirm`). Postgres refuses the drop while an index depends on either extension, and the transaction leaves both installed. `pgvector` stays installed.
- With `search` set, `plan` and `apply` query the database, which wakes a suspended compute. Omitting `search` leaves the extensions alone and makes no database connection.
- Lakebase Search needs Postgres 16 or later. On Postgres 15, `plan` and `apply` report a conflict that no flag resolves.
- Create your search indexes in a migration that runs after `apply`, such as a `hooks.deploy.after` hook.
- `pullConfig` and `inspect` report `search: true` when both extensions are installed, only with `search: true` in their options, since reading them wakes the compute. `neon config status --search` and `config init --from-branch` read them. When that read fails, `--from-branch` leaves `search` out and warns.

### Realtime (`preview.realtime`)

`preview.realtime` turns on Neon Realtime. `true` leaves the branch's allowed origins as they are, and `false` turns Realtime off. `allowedOrigins` sets which browser origins can connect, as one list for every branch:

```ts
export default defineConfig({
  preview: {
    realtime: { allowedOrigins: ["https://app.example.com"] },
  },
});
```

To choose the list per branch, pass a function. It receives the same frozen `BranchTarget` as the `branch` closure and returns the list:

```ts
export default defineConfig({
  preview: {
    realtime: {
      allowedOrigins: (branch) =>
        branch.isDefault ? ["https://app.example.com"] : ["*"],
    },
  },
});
```

- A list has at most 16 entries: `http` or `https` origins without a path, or `"*"` alone. `[]` and `["*"]` allow every origin.
- The function must return a list for every branch. `undefined` is an error, because a new branch starts with its parent's list and would silently keep it. An async function is an error too. Errors name the branch.
- `plan`, `apply`, and `createBranch` (`neon config plan`, `neon deploy`, `neon checkout`) call it, possibly more than once per command. Before a new branch exists, only `name` and `exists: false` are set. `neon dev`, `neon env pull`, and `parseEnv` never call it.
- A new branch made with `neon checkout` or `createBranch` gets its own list right away. On any other branch that already has Realtime, including one made in the Console or with `neon branches create`, a different list is an override (`updateExisting`, `--update-existing`, or `confirm`).
- `neon config add realtime --allowed-origin` doesn't replace a function. Edit the function instead.
- A Neon CLI or `@neon/config` that predates the function form stops with `preview.realtime: Invalid input` before it changes anything. Update both.

### Env files (`envFiles`)

`envFiles` lists the dotenv files the Neon CLI writes the branch's env vars into, for a monorepo with `neon.ts` at the root and an env file per app:

```ts
export default defineConfig({
  envFiles: ["apps/api/.env.local", "apps/web/.env.local"],
});
```

To pick the files per branch, pass a function. It receives the same frozen `BranchTarget` as the `branch` closure (`name`, `id`, `exists`, `parentId`, `isDefault`, `isProtected`, `expiresAt`) for the branch being pulled, and returns the list. With this one, the database package gets connection strings for every branch except protected ones:

```ts
export default defineConfig({
  envFiles: (branch) =>
    branch.isProtected
      ? ["apps/web/.env.local"]
      : ["apps/web/.env.local", "packages/database/.env"],
});
```

A pull writes only the files the list names, so a file left out keeps the variables an earlier pull wrote: after a pull of a protected branch, `packages/database/.env` above still holds the previous branch's. Keep each app on one file across branches, too. If a function returns `apps/web/.env` for one branch and `apps/web/.env.local` for another, Next.js loads `.env.local` over `.env`, so the old `.env.local` values stay in effect.

Paths are relative to the directory that holds `neon.ts` and must stay inside it. Validation rejects an empty list, absolute paths, backslashes, `..` segments that leave the directory, a path ending in `/`, and two entries that name the same file. A function's list is checked the same way each time it runs, and the error names the branch. `resolveEnvFiles(config, branch)` returns the list for a branch. The field configures local tooling only and has no effect on `apply`.

## Functions

The three operations mirror the Terraform mental model: **`inspect`** (read live state), **`plan`** (dry-run diff), **`apply`** (reconcile).

`projectId` and `branchId` are **required** — there is no `.neon`/env fallback. (`projectId` is required because the Neon management API addresses every branch through its project; deriving it from a branch id would need an extra discovery round-trip.)

```ts
import config from "../neon";
import { inspect, plan, apply } from "@neon/config-runtime/v1";

const target = { projectId: "patient-art-12345", branchId: "main" };

// Dry-run: what would apply do for this branch? No mutations.
const diff = await plan(config, target);

// Apply the policy to a branch. Never creates projects/branches.
await apply(config, { ...target, updateExisting: true });

// Read a branch's live Neon state as a plain object.
const live = await inspect(target);
```

| Function | Description |
| --- | --- |
| `inspect(options)` | Returns the branch's live Neon state (project + branch metadata and a reverse-engineered `BranchConfig`). Read-only. |
| `plan(config, options)` | Returns the dry-run diff — what `apply` would do for the branch, with no mutations. Returns a `PushResult` whose `applied` holds the plan and `conflicts` holds blocking drift. |
| `apply(config, options)` | Reconciles your local `neon.ts` policy onto the branch. Pass `updateExisting` to auto-confirm overriding existing remote settings and `allowProtectedBranch` to auto-confirm applying to a protected branch. |

`options` requires both `projectId` and `branchId` (a Neon branch id, `br-…`). Resolve branch names to ids before calling.

**Pass `apiKey` explicitly** (or inject your own `api` adapter). This package reads no environment variables and no files on your behalf — it will not pick up `NEON_API_KEY` or `~/.config/neonctl/credentials.json`, and omitting the key raises `PLATFORM_MISSING_API_KEY`. Resolving where a credential comes from belongs to the application or CLI embedding this package, because only it knows which ambient sources its users expect. `packages/cli` and `packages/env`'s `neon-env` both implement that chain; the latter's `src/lib/cli/resolve-api-key.ts` is a ~60-line reference implementation of flag → `NEON_API_KEY` → stored credentials.

## Lower-level engine

`inspect` / `plan` / `apply` / `pushConfig` / `pullConfig` live in [`@neon/config-runtime`](../config-runtime). This package keeps `defineConfig`, `loadConfigFromFile`, `createRealNeonApi`, `diffConfig`, the `PlatformError` base class + `ErrorCode` enum, the `errors` and `schemas` namespaces, and the supporting types.

```ts
import {
  defineConfig,
  loadConfigFromFile,
  createRealNeonApi,
  PlatformError,
  ErrorCode,
  errors,
  schemas,
} from "@neon/config/v1";
```

## Safety Rules

- `apply` / `pushConfig` never creates projects or branches.
- `auth: {}` and `dataApi: {}` enable those integrations with Neon defaults. Absence of `dataApi` leaves an existing Data API alone. `dataApi: false` / `dataApi.enabled: false` disables it (an override: `updateExisting` or `confirm`). `auth.enabled: false` still leaves Auth alone.
- `search: false` drops the Lakebase Search extensions (an override: `updateExisting` or `confirm`). Absence of `search` leaves them alone.
- Mutable branch drift (`protected`, `ttl`, `postgres.computeSettings`) is reported as a conflict unless `updateExisting` is passed (or a `confirm` callback is supplied to `pushConfig`).
- Applying to a branch with the `protected` flag set on Neon requires `allowProtectedBranch` (or a `confirm` callback).
- Omitted `customDomains` leave remote registrations alone. The static list applies only on the default branch (see [Default-branch-only fields](#default-branch-only-fields)). `[]` in branch tuning registers nothing on that branch. Delete with `neon function domains delete`.

## Env vars

Connection-string resolution/injection lives in the companion package [`@neon/env`](../env), which depends on this package for the `Config` type and the Neon API client.
