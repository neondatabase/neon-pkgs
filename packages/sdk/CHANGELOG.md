# @neon/sdk

## 8.1.2

### Patch Changes

- 0aeb33d: The SDK now retries a `GET` that answers `500` or `502`, so one failed readiness poll no longer reports a branch or project that Neon already created as failed. Mutations are still never resent after a `500` or `502`.

## 8.1.1

### Patch Changes

- a8e6d48: When Neon returns `423 Locked` without a usable `Retry-After`, the SDK waits 1–2 seconds before the first retry and 2–4 seconds before the second. This gives operations such as a compute restart time to finish before a branch reset retries.

## 8.1.0

### Minor Changes

- 26bce2e: `aiGatewayErrorMessage` from `@neon/sdk/ai-gateway` explains billing-country denials and points unknown model IDs to the branch catalog.

### Patch Changes

- b10bdf0: When a project has no room for another root branch, creating a schema-only branch or restoring a snapshot now fails with a message that says which branches count toward the limit and how to make room. Before, it said only `root branches limit exceeded`. The `branches.delete` tool no longer says that root branches can't be deleted.

## 8.0.2

### Patch Changes

- 6163211: `createNeonClient` with an OAuth access token sends a request answered 401 once more after a second, because the Neon API can reject a valid token for a moment. API keys (`napi_…`) and `retries: 0` still get the 401 at once.

## 8.0.1

### Patch Changes

- aaedecf: Document when `neon.functions.customDomains.register` requires an organization-owned project and how to verify the hostname with a DNS TXT record.

## 8.0.0

### Major Changes

- cccecff: Add `step` to Loki range queries in `neon.logs.loki.queryRange({ step })` and the `logs.loki.queryRange` tool. `LokiQueryRangeResponse.data` is now a union of `streams` and `matrix` results, with histogram series typed as `LokiMetricSeries`; check `data.resultType` (`result.data.data.resultType` for tool results) before reading `stream` or `metric` labels.

## 7.25.0

### Minor Changes

- aabbf16: Set `concurrency` in `neon.functions.deploy()` to limit WebSocket connections per instance on supported projects. Deployment results expose the configured limit, and `OperationAction` includes the steps of a Postgres version upgrade.

## 7.24.1

### Patch Changes

- bee0bd2: Clarify current log query and discovery choices in the SDK documentation and generated API comments.

## 7.24.0

### Minor Changes

- 77b736a: Switch a Postgres role between password and OIDC authentication with `postgres.roles.update`. Use `organizations.spendingLimit.set` with `spendingLimitEnabled: false` for notifications only, or `organizations.spendingLimit.disable()` to turn off suspension without changing the threshold; `spendingLimit.get()` now types `status`, `enforcement_status`, and `current_usage_cents`.

## 7.23.1

### Patch Changes

- 7596337: When a host answers with a 2xx HTML page instead of the Neon API, for example an `--api-host` that points at a web app or a proxy page, `@neon/sdk` now returns a `NeonClientError` that names the URL. `neon projects list` prints that error instead of crashing with a `TypeError`, and commands such as `neon orgs list` no longer print empty results.

## 7.23.0

### Minor Changes

- c3f03ac: Refresh the vendored Neon OpenAPI spec. `neon.consumption.perProjectV2` and `perBranchV2` accept `group_by: "model"` (type `ConsumptionHistoryGroupBy`), which returns each `ai_gateway_*` metric once per model with the model name in each value's new `model` field. Project settings add `postgres_telemetry_enabled`, the raw `updateProject` response adds `failed_restart_endpoint_ids`, function deploys accept the `python314` runtime, and the logs query error `reason` adds `response_too_large`.

### Patch Changes

- e05a45a: API calls now send the API key only in the `Authorization: Bearer` header. Before, each generated API operation also sent it in `zenith` and `keycloak_token` cookies, and an `apiKey` function ran three times per request instead of once.
- a494710: `neon.functions.deploy` now uploads a `zip` given as a `File` with an empty name. Before, the API ignored it, so a first deploy failed with "no code bundle" and a redeploy kept serving the previous code.
- 4b3e668: A response whose connection drops before its body is complete now returns a `NeonNetworkError` (`kind: "network"`, with `reason` such as `UND_ERR_SOCKET`) instead of a `NeonApiError` with the response's status and the message `terminated`.
- 9149ca9: `retries` now applies to every page of a paginated method (`page()`, `all()`, `for await`) and to readiness polls (`waitForReadiness`, `operations.waitFor`, and the `realtime` mutations). These requests were sent once, so a single `423`, `429`, `503` or dropped GET connection failed the whole list or wait.

## 7.22.0

### Minor Changes

- e3645e3: Refresh the vendored Neon OpenAPI spec. The raw `getConsumptionHistoryPerProjectV2` and `getConsumptionHistoryPerBranchV2` responses add the optional `degraded_sources` (type `ConsumptionHistoryDegradedSources`, values `ai_gateway`), which lists sources whose metrics are missing because their read failed; the `neon.consumption` v2 methods still return items only. The logs `query`, `fields`, and `fieldValues` operations type a `429` returned with `Retry-After` when log read capacity is exhausted. `@neon/sdk/raw` also exports the new `VercelResourceTokenIdentity` type.

### Patch Changes

- 553e34e: When a mutation's wait for its operations times out, the error now names the project, branch, and compute, lists the operations still running, and says to wait for them to finish and check the current state before retrying.

## 7.21.0

### Minor Changes

- 3d6015a: Refresh the vendored Neon OpenAPI spec. `functions.deploy` accepts `config`, a JSON-encoded map of config variables whose values the API returns, and `environment` now patches only write-only secret variables. `NeonFunctionDeployment` adds `secrets` (secret names) and `config` (config names and values). `ProjectBranchLogSource` adds `ai_gateway`, which answers `404` `telemetry_not_enabled` while the project's AI Gateway logs are not enabled.

## 7.20.0

### Minor Changes

- 6cc611d: Refresh the vendored Neon OpenAPI spec. `revealCredential` types its 403 error, returned with code `AIGW_CREDENTIAL_NEON_MANAGED` when Neon manages the credential's AI Gateway policy (`rotateCredential` documents the same refusal). `OperationAction` adds `epc_endpoint_intent`, and the Neon Auth webhook and `disable_sign_up` fields have fuller descriptions.

## 7.19.1

### Patch Changes

- de832d2: `neon orgs spending-limit` and the SDK's `organizations.spendingLimit` now describe the amount as a spending notification threshold: Neon emails organization admins at 80% and 100% and keeps computes running. Command, method, and field names are unchanged.

## 7.19.0

### Minor Changes

- 6c4c05a: API errors now carry `cfRay`, the Cloudflare Ray ID from the response's `CF-Ray` header. It is the only id on an error Cloudflare returned itself, such as a 524 timeout; quote it, with `requestId` when present, in support requests. When the error body has no `request_id`, `requestId` now reads the `X-Neon-Ret-Request-Id` header the Neon API sends, then falls back to `X-Request-Id` as before.

## 7.18.0

### Minor Changes

- 8e50f04: `scopedKeyProjectId(error.body)` returns the project a project-scoped API key is limited to when the error is the API refusing that key a request outside its project, such as listing projects. Exported from `@neon/sdk` and `@neon/sdk/raw`.
- cae02f7: SQL tools now name the reason when the SQL endpoint sends no response (for example `ECONNRESET`) and keep the `fetch` failure as `cause`; `database.inspect` no longer reports this as an `InspectDiagnosticError`. `@neon/sdk` exports `describeTransportFailure`.

## 7.17.1

### Patch Changes

- 9329f5b: When a mutation waits for its operations and one ends `failed`, `error`, or `cancelled`, the error now names the project the operation ran on, plus its branch and compute when it has them. It also says the change may be partly applied, and says to wait for the project's other operations to finish and check the current state before retrying.

## 7.17.0

### Minor Changes

- 489e3be: Refresh the vendored Neon OpenAPI spec. `@neon/sdk/raw` adds `getRegionVpcEndpointServices` (`GET /regions/{region_id}/vpc_endpoint_services`, beta), which returns the AWS VPC endpoint service names for Private Networking in a region; `Organization` gains the optional `sso_enforcement_grace_until`, and `IdentityProviderId` adds `chatgpt`.

## 7.16.0

### Minor Changes

- 6222fd0: Add `neon.request({ method, path, query, body })` for any API route, with the client's auth, retries, and typed errors, and the `@neon/sdk/openapi` subpath to fetch, list, search, and describe the endpoints of the released Neon OpenAPI spec.

## 7.15.0

### Minor Changes

- 3471479: `branches.delete` now resolves to the deleted `Branch`, or `null` when the project has no branch with that id, instead of `void`. The `branches.delete` tool (`delete_branch` on the Neon MCP server) returns the same value instead of `null` for every call.

### Patch Changes

- 8aa3363: With `waitForReadiness`, `postgres.endpoints.create`, `update`, `start`, `suspend`, and `restart` now return the endpoint read after their operations finish, so `current_state`, `pending_state`, and `started_at` match a later `get`. The `create_postgres_endpoint`, `update_postgres_endpoint`, `start_postgres_endpoint`, `suspend_postgres_endpoint`, and `restart_postgres_endpoint` tools return that endpoint too.
- bf0da21: When `branches.create` or `branches.createAndConnect` is refused because the parent branch has an expiration date, `error.message` now names the parent and says how to proceed: branch from a parent without an expiration date, or remove the parent's expiration (`expires_at: null`) after the user agrees. The message ends with the API's own text, which `body.message` still holds verbatim; `status`, `code`, and `requestId` are unchanged.

## 7.14.3

### Patch Changes

- 2fe06c0: `createNeonClient` now retries a `GET` whose connection dropped before a response (`ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`) within the `retries` budget. This includes the lookups in `postgres.connectionString`, which also start retrying `423`, `429`, and `503`.

## 7.14.2

### Patch Changes

- dfc9ebe: `realtime.enable` with `waitForReadiness` now waits until the branch reports `enabled: true` as well as `pending: false`, so a read that still shows Realtime disabled no longer resolves as success.

## 7.14.1

### Patch Changes

- 804880e: `branches.delete` with readiness polling on no longer throws `NeonOperationError` when a cleanup operation fails after the branch is already deleted. It reads the branch back and resolves on 404. Through `@neon/tools`, this also fixes the `delete_branch`, `migrations.complete`, and `queryTuning.complete` tools.

## 7.14.0

### Minor Changes

- 3f196cb: Refresh the vendored Neon OpenAPI spec. `credentials.create` accepts `expires_at`, 1 minute to 365 days from now; omit it for a credential that never expires. Rotating a credential keeps its expiry, and an expired credential can't be rotated. `ProjectBranchLogSource` adds `neon_auth`, so `logs.query` and `logs.fieldValues` can filter on Neon Auth records; with `source: "neon_auth"` they answer `404` `telemetry_not_enabled` while the project's Neon Auth logs are not enabled.

## 7.13.1

### Patch Changes

- 1c31581: `neon.snapshots.restore` and the `restore_snapshot` tool no longer finalize by default. Without `targetBranchId`, the API restores onto the snapshot's source branch, so the old default replaced that branch (often production) with the snapshot's data. A restore now stays a separate branch unless you pass `finalize: true`:

  ```ts
  await neon.snapshots.restore({ projectId, snapshotId, finalize: true });
  ```

  The tool descriptions now say that finalize replaces the target branch, and both `restore_snapshot` and `finalize_branch_restore` tell agents to ask the user first.

## 7.13.0

### Minor Changes

- bc669f5: Add `neon.auth.logsExport.update({ projectId, branchId, enabled })` and the `auth.logsExport.update` tool, which turn the export of Neon Auth events to Neon Platform logs on or off for a branch. `@neon/sdk/raw` gains `updateNeonAuthLogsExport`. The refreshed spec also adds `discord` to `NeonAuthOauthProviderId` and `logs_export` to `NeonAuthPluginConfigs`.

## 7.12.0

### Minor Changes

- 3046aec: Add Neon incident reporting from neonstatus.com: `listNeonIncidents()` and `neon.incidents.list()` in `@neon/sdk` (also on the `@neon/effect` client), the `list_incidents` tool (`incidents.list`) in `@neon/tools`, and the `neon incidents` command. None of them need a Neon credential.

## 7.11.0

### Minor Changes

- 53516b8: Add `neon.logs.loki.queryRange`, `labels`, and `labelValues` for the branch's Loki-compatible read API. They return Loki's response bodies unchanged, with nanosecond timestamp strings and truncation `warnings`. API errors whose body carries a string `error` now use it as the error message.

## 7.10.0

### Minor Changes

- a564258: Add Neon Auth branch settings to `neon.auth`: `allowLocalhost.get|update`, `emailAndPassword.get|update`, `emailProvider.get|update|sendTest`, `plugins.get`, `plugins.magicLink.update`, `plugins.organization.update`, `plugins.phoneNumber.get|update`, and `webhooks.get|update`, with matching `auth.*` tools. The email provider and plugins tools return the SMTP password and OAuth client secrets as `""`.

## 7.9.0

### Minor Changes

- 30e938a: Add `neon.organizations`: `get`, `members.list|get|update|remove`, `invitations.list|create`, `spendingLimit.get|set|delete`, and `apiKeys.list|create|revoke` for organization API keys. Every method takes `orgId` and defaults to the client's `orgId`. `@neon/tools` publishes them as `organizations.*` tools, with approval required for every write, and `@neon/effect` streams `organizations.members.list`.

## 7.8.2

### Patch Changes

- 9288206: A path parameter of `.` or `..` now fails with a `NeonClientError` before any request is sent, including direct calls such as `client.get({ url, path })` on a client from `createClient`. Previously the URL resolved it as a dot segment, so the request could reach a different API route, such as `branchId: ".."` listing every compute in the project. The CLI applies the same check to the bucket, object, custom domain, Functions, and claimable project paths it builds itself.

## 7.8.1

### Patch Changes

- 891072b: Refresh the vendored OpenAPI spec. The Neon Auth email and password config gains `revoke_sessions_on_password_reset`, which revokes all of a user's sessions when their password is reset, and `zUpdateNeonAuthEmailAndPasswordConfigBody` in `@neon/tools/schemas` accepts it.

## 7.8.0

### Minor Changes

- f4b216f: Create read-only and read-write Postgres roles. `neon.postgres.roles.create` and the `postgres.roles.create` tool take `access: "read_only" | "read_write"` with an optional `databaseName` and `schemas`, and `neon roles create` takes `--access`, `--database`, and `--schema`. Without `access`, roles are still created by the Neon API and join `neon_superuser`, as before.

## 7.7.0

### Minor Changes

- 9b8d302: Realtime, Neon Functions, function triggers, Object Storage, and AI Gateway calls on a project outside the regions that run them now fail with a `NeonNotFoundError` that names the project's region and the supported regions (`aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, `aws-ap-southeast-1`), followed by the API's original "not available" message.

## 7.6.1

### Patch Changes

- 207d650: Refresh the vendored OpenAPI spec. Neon Auth OAuth providers now include `apple`, and the OAuth provider types gain `apple_team_id`, `apple_key_id` and `microsoft_tenant_id`.

## 7.6.0

### Minor Changes

- d7b777c: Add `neon.auth.oauthServer.get|update` for the Neon Auth OAuth provider plugin (OAuth 2.1 authorization server, including MCP) and `neon.auth.oauthClients.list|get|create|update|delete|rotateSecret` for its OAuth clients, with matching `auth.oauthServer.*` and `auth.oauthClients.*` tools.

## 7.5.0

### Minor Changes

- c745d8e: Add `neon.projects.count()`, which returns the number of active projects in the organization without paging through `projects.list()` (`GET /projects/count`, beta). It takes `{ org_id? }` and defaults to the client's `orgId`. `@neon/tools` publishes it as the `projects.count` selector (`count_projects`), and `@neon/effect` exposes it as an `Effect<number>`.
- d23ace5: Add `countProjects` (`GET /projects/count`, beta) from the live Neon API spec: it returns `{ count }` for the active projects in an organization without paging through them. It is in `@neon/sdk/raw`, and `@neon/tools/schemas` exports its `zCountProjectsQuery` schema. The consumption history metric docs now list the Neon Functions metrics (`functions_active_capacity_microseconds`, `functions_waiting_capacity_microseconds`, `functions_invocations`, `functions_egress_bytes`).

## 7.4.0

### Minor Changes

- cb6a151: Refresh the vendored Neon API spec for Neon Auth OAuth provider MCP settings. `NeonAuthOAuthProviderMcp` and `NeonAuthOAuthProviderMcpUpdate` gain `client_id_metadata_documents`, which controls whether MCP clients may identify themselves with an https Client ID Metadata Document (CIMD) URL. `dynamic_registration` is now documented as legacy and defaults to `false`. The `@neon/tools/schemas` request schemas accept the new field.

### Patch Changes

- 8b0e72b: `neon.realtime` readiness polling reads the Realtime state immediately instead of after the first `pollIntervalMs`, so a `wait.timeoutMs` shorter than the interval no longer times out without checking.

## 7.3.0

### Minor Changes

- 0cee585: Add the Neon Auth OAuth provider endpoints from the latest Neon API spec. `@neon/sdk/raw` gains `getNeonAuthOAuthProviderPlugin`, `updateNeonAuthOAuthProviderPlugin`, and `listNeonAuthOAuthClients` / `createNeonAuthOAuthClient` / `getNeonAuthOAuthClient` / `updateNeonAuthOAuthClient` / `deleteNeonAuthOAuthClient` / `rotateNeonAuthOAuthClientSecret`; `@neon/tools/schemas` gains their request schemas.

## 7.2.0

### Minor Changes

- 5f572b6: Add `neon.realtime` with `get`, `enable`, `disable`, `secret`, and `rotateSecret` for branch Realtime. `enable` waits until the change is applied by default; `disable` and `rotateSecret` wait with `waitForReadiness: true`. `@neon/tools` publishes `realtime.get`, `realtime.enable`, `realtime.disable`, and `realtime.rotateSecret` as tools, which wait for the change; `realtime.secret` is not a tool.

## 7.1.0

### Minor Changes

- 025988c: Add generated API methods and types for enabling, inspecting, disabling, and rotating Neon Realtime on a branch, including retrieving its shared secret.

## 7.0.1

### Patch Changes

- d1ddfe5: Refresh the vendored Neon API spec. `data_storage_bytes_hour` on `Project` and on consumption history v1 timeframes is now marked `@deprecated` (the API always returns 0; use the v2 consumption history endpoints), and it is typed as always present on consumption timeframes, matching what the API returns.

## 7.0.0

### Major Changes

- add1b82: Remove snapshot slugs. The Management API no longer accepts or returns `slug`, so `snapshots.create({ slug })` and `Snapshot.slug` (SDK, tools) and `neon snapshots create --slug` (CLI) are gone; snapshots resolve by id or unique name.

## 6.1.2

### Patch Changes

- 68e59c2: Fix the published type declarations. Projects that type-check dependencies (no `skipLibCheck`) failed to compile on `raw.d.ts` (`Cannot find name 'raw_d_exports'`), and with `skipLibCheck` the `raw` namespace from `@neon/sdk` was typed as `any`. `raw` is now fully typed.

## 6.1.1

### Patch Changes

- 7e1b4d2: Refresh the vendored Neon API spec. `synthetic_storage_size_bytes` on consumption history v1 responses is now marked `@deprecated` (the API always returns 0; use the v2 consumption history endpoints), and `@neon/sdk/raw` exports the new `ScimToken` schema types.

## 6.1.0

### Minor Changes

- 5f8ac0a: Support an optional snapshot slug when creating snapshots, and expose the slug on snapshot results.

## 6.0.0

### Major Changes

- 345568a: `neon.triggers` accepts `storage_object_created` alongside `schedule`. `create`/`update` keep the request `type` on the return type. `list`/`get` return the `Trigger` union — narrow before reading kind-specific fields. The generated schedule trigger type no longer includes `source_branch_id`.

## 5.0.0

### Major Changes

- b9907b8: Change ergonomic SDK resource methods to accept one flat named parameter object followed by optional call options. Update tools to bind the new method shapes while preserving their published input schemas.

## 4.2.0

### Minor Changes

- ad78f8b: `consumption.perProject`, `perProjectV2`, and `perBranchV2` now default `org_id` from the client's `orgId` and accept a camelCase `orgId` override. Snake_case `org_id` still works.

## 4.1.0

### Minor Changes

- 0d4dd06: Wrap Function triggers (`neon.triggers`) and credential reveal/rotate. Create input scopes stay `CredentialScope`; responses now type `GrantedCredentialScope[]`. Branch delete no longer accepts `hard_delete`. `@neon/tools/schemas` no longer exports `zDeleteProjectBranchQuery`.

## 4.0.0

### Major Changes

- 640adad: `CallOptions` now accepts `wait: { pollIntervalMs?, timeoutMs? }`, so a single client can use a longer readiness budget on one `projects.create` without changing the rest. Client `wait` no longer accepts `signal`; pass `signal` on the call. `operations.waitFor` still takes top-level `pollIntervalMs`, `timeoutMs`, and `signal`.

### Minor Changes

- bb909d2: `createNeonClient` now throws a `"client"`-kind error when `apiKey` is missing or `""`, instead of sending an unauthenticated request and surfacing a 401 on the first call. A function that later returns empty is still accepted at construction.
- 780119e: `NeonTimeoutError` is now the abstract base of `NeonRequestTimeoutError` (`source: "request"`) and `NeonWaitTimeoutError` (`source: "wait"`, plus `operations` for `neon.operations.waitFor`). `kind` remains `"timeout"`. Direct construction uses the subclasses.

### Patch Changes

- 86baf96: README Cancellation & deadlines examples now compile. Abort uses `list({}, { signal })`; a request timeout is `source === "request"`.
- fae6ba7: Docs: `CallOptions` is `throwOnError`, `waitForReadiness`, `requestTimeoutMs`, `wait`, and `signal`. `retries`, `orgId`, `baseUrl`, and `fetch` are client-wide; per-request org selection uses method input (`org_id` / `fromOrgId`).
- df4dfc2: `retries` is validated at `createNeonClient`. `NaN`, `Infinity`, fractions, and negatives throw a `"client"`-kind error instead of retrying forever (`NaN`/`Infinity`) or being accepted silently. `0` and the default `2` are unchanged.

## 3.2.0

### Minor Changes

- 9ac65e5: `Paginated.page()` and `Paginated.all()` now honour `throwOnError` (client-wide and per call), matching every other method. With `throwOnError: true` they resolve to the bare page / item array and reject on failure instead of always returning `{ data, error }`. `Paginated<T>` gained a second type parameter `Throw` (default `false`), and `Consumption` is now generic over the client's `throwOnError` like the other resources. Default (`throwOnError: false`) clients are unaffected; the async iterator still throws on a page error.
- ed53d40: `error.kind` now narrows. `NeonResult` and `RawResult` type `error` as `NeonErrorUnion`, and every error class carries a literal `kind`, so `if (error?.kind === "not_found") error.status` compiles without `instanceof`. New `NeonClientError` (`kind: "client"`) replaces the bare `NeonError` the SDK used for SDK-side failures. `isNeonError` is the type guard for `catch` after `throwOnError`. `instanceof NeonError` still matches; `instanceof NeonApiError` still matches 404/401/429 subclasses.

### Patch Changes

- 0474691: `NeonClient` now defaults its type parameter to `false`, so `NeonClient` can be used without a type argument to describe the client returned by `createNeonClient({ apiKey })`. `NeonClient<true>` continues to describe a `throwOnError: true` client.
- 79494fe: `createNeonClient({ waitForReadiness: false })` now turns off readiness polling on `projects.create`, `projects.createAndConnect`, `branches.create`, and `branches.createAndConnect`. Those methods still default polling on when the client option is unset. Per-call `{ waitForReadiness }` still wins.

## 3.1.0

### Minor Changes

- ba16d4d: List, register, and delete branch custom domains on the SDK, tools, and CLI. v1 points a domain at a function.

## 3.0.0

### Major Changes

- 4211669: `branches.create` attaches a read-write endpoint by default; pass `noCompute: true` (tools: `no_compute`) to skip it. `createWithCompute` is now `createAndConnect`. `create` returns the resource without a connection string; `createAndConnect` returns a URI.

## 2.3.0

### Minor Changes

- 9b322e7: Add `branches.resetFromParent` and `branches.compareSchema` to the SDK and as tools (`reset_from_parent_branches`, `compare_schema_branches`).

## 2.2.0

### Minor Changes

- 93b93dc: `sendNeonAuthEmailProviderTest` is now on the generated raw client and in `@neon/tools`. It tests a branch's saved email provider without re-supplying the SMTP password. `sendNeonAuthTestEmail` is deprecated but still available for unsaved full SMTP configs.

## 2.1.0

### Minor Changes

- 5c57d00: Email-server GET responses now use `StandardEmailServerResponse` / `NeonAuthEmailServerConfigResponse`. `StandardEmailServer` is the write shape and its fields are optional, so a Better Auth project can send a partial update. A Stack Auth project still needs all six fields or the API returns 400. Code that read `host` (or the other five fields) off `StandardEmailServer` should switch the annotation to `StandardEmailServerResponse`.

## 2.0.0

### Major Changes

- 4497de8: **Breaking:** `neon.branches.recover` is removed. Neon stopped publishing `POST /projects/{project_id}/branches/{branch_id}/recover` in its OpenAPI spec, so the generated client no longer carries the operation. The endpoint still answers in production, so reach it through the low-level client until it returns to the spec and the wrapper with it:

  ```ts
  import type { BranchRecoverResponse } from "@neon/sdk";

  const { data } = await neon.client.post<{ 200: BranchRecoverResponse }>({
    url: "/projects/{project_id}/branches/{branch_id}/recover",
    path: { project_id: projectId, branch_id: branchId },
  });
  const branch = data?.branch;
  ```

  That envelope carries the API's own error body rather than a `NeonError`, and the `{ 200: … }` wrapper is required — passing `BranchRecoverResponse` directly resolves to a union of its members. `neon.projects.recover` is a different endpoint and is unaffected.

  The same spec refresh adds two namespaces: `neon.projects.members` (`list`, `setRole`, `removeRole`) for the per-project roles of organization members, and `neon.logs` (`query`, `fields`, `fieldValues`) for branch logs.

## 1.5.0

### Minor Changes

- 4fb2ea4: Make cancellation work, and let a call be bounded.

  `CallOptions.signal` was documented on every method but never reached the request: the
  execution core passed only the client into each generated call, so aborting a call let it
  run to completion. The one place a signal did have an effect — interrupting the sleep
  between retries — rejected with a raw `DOMException`, so a client promising
  `{ data, error }` threw, and a `throwOnError` client threw something that was not a
  `NeonError`.

  - **`signal` now reaches the request** on all 91 ergonomic call sites, plus paginated
    `list()`, and the multi-request `postgres.connectionString` resolver.
  - **`requestTimeoutMs`** bounds a request and its retries, on the client or per call.
    Unset by default, so existing calls stay unbounded; pass `Infinity` on a call to opt out
    of a client-wide value. It is separate from `wait.timeoutMs`, which budgets readiness
    polling. Invalid values are rejected at construction rather than silently firing
    immediately.
  - **New `NeonAbortError`** (`kind: "aborted"`) for caller cancellation, distinct from
    `NeonTimeoutError` (`kind: "timeout"`) because a timeout is worth retrying and a
    cancellation is not. Both arrive through the result envelope; neither escapes as a
    `DOMException`.
  - **Paginated `list()` methods accept per-call options** after their query, so a walk can
    be cancelled or bounded like any other call. A deadline covers one consumption of the
    list rather than each page.
  - **`Retry-After` is honoured, not capped.** It previously multiplied straight into a
    sleep, so `Retry-After: 3600` parked a call for an hour; the HTTP-date form parsed as
    `NaN` and fell through to generated backoff, retrying far sooner than instructed. The
    delay is never shortened now — when honouring it would exceed 10s or the remaining
    deadline, the SDK stops retrying and surfaces the real `423`/`429`/`503`.

  Cancellation is classified from the SDK's own deadline state rather than by matching error
  names, because the generated client reports auth, serialization, interceptor, transport and
  parsing faults through one channel. A transport failure that merely looks like an abort
  stays a `NeonNetworkError`.

  **Compile-time note.** `NeonErrorKind` gains `"aborted"`. Widening that union can break a
  consumer whose `switch` over `error.kind` is exhaustive with a `never` check — such code
  stops compiling until the new case is handled. This ships as a minor deliberately: an error
  taxonomy has to be able to grow, and treating every new kind as breaking would either
  freeze it or force a major for each addition. Nothing changes at runtime for existing
  kinds, and no existing kind changes meaning.

### Patch Changes

- c8e1e74: Close three gaps in the cancellation and deadline work.

  - **A malformed `Retry-After` no longer causes an immediate retry.** Requiring
    `/^\d+$/` for delta-seconds sent invalid values on to `Date.parse`, which reads `-1`,
    `1.5` and `+5` as dates in 2001. Those are in the past, so the delay clamped to `0` and
    the SDK retried at once — the opposite of what the header asks. A numeric-looking value
    that is not valid delta-seconds is now rejected outright.
  - **A `wait.timeoutMs` larger than `2147483647` no longer expires almost immediately.**
    `setTimeout` collapses any delay past that to 1ms (`TimeoutOverflowWarning`), and
    readiness budgets have always accepted arbitrarily large values. Deadline timers are
    re-armed in chunks, so a large budget behaves as written.
  - **A `snapshots.restore` `preview` callback that throws no longer escapes the result
    contract.** A callback cooperating with its signal throws an `AbortError`, which
    propagated out of a client that promised `{ data, error }`. A throw is now reported as
    `NeonAbortError` when the signal fired and as a `client`-kind `NeonError` otherwise,
    both saying the restored branch is left un-finalized.

  Also: a readiness timeout message counts the operations still outstanding rather than the
  round's starting total, and the readiness tests now cancel and expire during an in-flight
  poll instead of only between polls.

## 1.4.1

### Patch Changes

- 923ebbb: Stop publishing vitest and its transitive dependencies inside the package.

  `dist/node_modules/` held 743KB of `vitest`, `chai`, `expect-type`, `loupe` and
  `tinyrainbow` — 28% of the unpacked tarball — because `src/neon/client.test-d.ts`
  imports `expectTypeOf` and the tsdown `entry` globs excluded only `*.test.ts`, not
  `*.test-d.ts`. tsdown externalizes what `dependencies` lists and inlines everything
  else, so a devDependency import from any matched file gets copied into the output.
  `@neon/sdk` is published as zero-dependency, so nothing belongs there.

  The globs now match the exclusions `@neon/config` and `@neon/env` already used, and
  `pnpm build` fails if the artifact regresses: `scripts/check-dist.mjs` rejects a
  `dist/` that carries bundled dependencies, emitted test files, a non-empty
  `dependencies` map, or a bare runtime import a consumer could not resolve.

  No API change.

## 1.4.0

### Minor Changes

- 630f102: Make errors diagnosable in production builds.

  - Error class names are now string literals rather than derived from the constructor, so they survive bundling. Previously every error surfaced as `s` or `r` in a minified consumer, which broke log reading and error-tracker grouping.
  - `NeonNetworkError` gains a `reason` field carrying the most specific transport reason available (an `errno` code such as `ECONNRESET`, otherwise the innermost non-empty message), and interpolates it into `message`. A DNS failure, a reset connection, and a timeout no longer share one indistinguishable string.

## 1.3.0

### Minor Changes

- Refresh the vendored Neon OpenAPI spec and regenerated client, and narrow the backup-schedule `frequency` in the ergonomic layer.

  - **Regenerated from the latest spec:** `OperationAction` gains `epc_sync` (additive), and the backup-schedule update endpoint + `BackupScheduleItem.frequency` descriptions now document only `daily` / `weekly` / `monthly` (dropping `hourly` / `yearly`). The generated `frequency` stays `string` — the spec documents the allowed values in prose, not as an `enum` — so the type-level narrowing lives in the ergonomic layer.
  - **Ergonomic layer:** `snapshots.setSchedule` now takes a `SetScheduleInput` whose entries' `frequency` is narrowed to the new `SnapshotFrequency` union (`"daily" | "weekly" | "monthly"`), so unsupported values are rejected at compile time instead of by the API. `getSchedule` still returns the server-controlled `BackupSchedule` unchanged (received data stays wide).
  - **New exported types:** `SnapshotFrequency`, `BackupScheduleItemInput`, `SetScheduleInput`, plus the previously-unexported `UpdateSnapshotInput`.

  Snapshot expiration (`expiresAt` / clearing with `null`) already shipped in 1.1.0 and is unchanged here.

## 1.2.0

### Minor Changes

- a8e4937: Refresh the vendored Neon OpenAPI spec and regenerated client to track the live API.

  - `PgVersion` now allows major version `19` (max bumped `18` → `19`). Postgres 19 is being rolled out and is only accepted in regions where it has been enabled; requesting it elsewhere returns an error. The type description is updated to reflect GA vs. rollout versions.
  - `OperationAction` gains two new values, `tenant_detach_safekeepers` and `tenant_attach_safekeepers`.

  No wrapped operations were added or removed (163 operations, coverage unchanged), so the ergonomic `createNeonClient` surface is unaffected — this is a pure type/spec refresh.

## 1.1.1

### Patch Changes

- 22d5cdd: Reference the `neon` CLI over `neonctl` in user-facing output and docs. The CLI
  ships both the `neon` and `neonctl` binaries; `neonctl` keeps working as an
  alias, but `neon init` now emits `neon …` commands, status messages, and
  agent-facing prompts using the cleaner `neon` name, and the package READMEs
  document `neon`. Internal package install/version checks and the
  `~/.config/neonctl/` config path are unchanged.

## 1.1.0

### Minor Changes

- dba7d3f: Refresh the vendored Neon OpenAPI spec and regenerated client, and surface the new snapshot expiration control ergonomically.

  - `snapshots.update(projectId, snapshotId, input)` now accepts `expiresAt` (ISO 8601). Omit it to leave the current expiration unchanged, pass a future timestamp to set an absolute expiration, or pass `null` to clear it so the snapshot never expires — matching the camelCase `expiresAt` already used by `snapshots.create`.
  - Regenerated types pick up the renamed `ProjectPermissionLevel` values (`VIEWER` / `EDITOR` / `ADMIN`, previously `CAN_VIEW` / `CAN_EDIT` / `CAN_MANAGE`) to track the live API.

## 1.0.0

### Major Changes

- d511ca4: v1.0.0 — unify the raw layer on the ergonomic result contract, and wrap the high-value
  auth/permissions surface.

  **Raw layer (breaking).** Every `raw.*` operation (and `@neon/sdk/raw`) now speaks the same
  contract as `createNeonClient`: it resolves to a `{ data, error }` `NeonResult` by default,
  or the bare resource when you pass `throwOnError: true` (throwing the typed `NeonError`
  hierarchy). The hey-api `{ data, request, response }` envelope and the `responseStyle`
  switch have been removed from the public raw surface — `throwOnError` is the only switch and
  the return type always tracks it. This fixes the two long-standing raw-layer papercuts:
  `throwOnError` now really returns the bare resource, and the success type narrows correctly.

  Migration: replace `const r = await raw.getProject({ …, throwOnError: true, responseStyle: "data" })`
  with `const project = await raw.getProject({ …, throwOnError: true })`, and drop any
  `unwrapRaw`/`responseStyle` workarounds. Default (non-throwing) calls now return
  `{ data, error }` with a typed `NeonError` instead of the raw `GeneralError` envelope.

  **New ergonomic namespaces.** `neon.auth` (branch-scoped Neon Auth: `get`/`create`/`disable`/
  `updateConfig`, plus `auth.oauthProviders`, `auth.trustedDomains`, `auth.users`),
  `neon.projects.permissions` (`list`/`grant`/`revoke`), `neon.projects.recover`, and
  `neon.postgres.endpoints.listByBranch`.

### Minor Changes

- 9b2794e: Refresh the OpenAPI spec and add ergonomic wrappers for beta branch APIs (storage, buckets, functions, credentials, AI gateway, branch recovery).

## 0.2.0

### Minor Changes

- Support Node.js >= 20.19 at runtime. Every published package now declares
  `engines.node: ">=20.19.0"` — the real floor of its dependency tree — instead of `>=22`, so the
  packages install and run cleanly on Node 20 without any dependency downgrades (`neonctl` moves
  from `>=20.18.1` to `>=20.19.0` to match `chokidar@5`). Contributing to the repo still requires
  Node 22 (pnpm + SDK codegen); see `CONTRIBUTING.md`.

## 0.1.0

### Minor Changes

- 21a7202: Initial release of `@neon/sdk` — the official TypeScript SDK for the Neon API, and the successor to `@neondatabase/api-client`.

  Generated from Neon's [OpenAPI specification](https://neon.com/api_spec/release/v2.json) with [`@hey-api/openapi-ts`](https://heyapi.dev) on top of a Fetch-based client (no `axios`), so it runs unchanged on Node.js, Bun, Deno, edge runtimes, and the browser. Ships as a tree-shakeable, ESM-only package (`sideEffects: false`).

  Two layers, one package:

  - **`createNeonClient`** — an ergonomic client: authenticate once, `{ data, error }` results (or `throwOnError`, which narrows the return types), automatic retries on safe statuses, readiness polling (`waitForReadiness` + `operations.waitFor`), auto-pagination, and a typed `NeonError` hierarchy — organized into resource namespaces (`projects`, `operations`; more to follow).
  - **`raw`** — the full generated 1:1 surface: every endpoint as a standalone, tree-shakeable function plus client primitives. Available as the `raw` namespace and at the `@neon/sdk/raw` subpath. All request/response/error types are re-exported flat.

  The codegen reclassifies the spec's `default` error responses as `4XX` so success `data` types stay clean (no `GeneralError` leaking onto the data channel). A `coverage` test guards against drift: it fails CI whenever the generated operation set changes, forcing each new endpoint to be wrapped or consciously left raw-only.
