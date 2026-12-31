# @neon/tools

## 4.1.2

### Patch Changes

- 51fc7be: The `realtime.enable` description says that enabling Realtime deletes no data and that clients briefly disconnect, and asks the agent to confirm first only when the project serves live traffic.

## 4.1.1

### Patch Changes

- b10bdf0: When a project has no room for another root branch, creating a schema-only branch or restoring a snapshot now fails with a message that says which branches count toward the limit and how to make room. Before, it said only `root branches limit exceeded`. The `branches.delete` tool no longer says that root branches can't be deleted.
- Updated dependencies [26bce2e]
- Updated dependencies [b10bdf0]
  - @neon/sdk@8.1.0
  - @neon/effect@0.6.3

## 4.1.0

### Minor Changes

- fc32a13: `branches.create` accepts `schema_only: true`, which copies the parent's schema without its rows. It works with `parent_id`, `parent_lsn`, `parent_timestamp`, and `compute`, and rejects `no_compute`.

## 4.0.2

### Patch Changes

- 6163211: `resources.search`, `migrations.prepare` and `queryTuning.prepare` now retry their shared-projects and branch-creation requests: on `423`, `429` and `503`, and once when an OAuth token is rejected.
- Updated dependencies [6163211]
  - @neon/sdk@8.0.2
  - @neon/effect@0.6.2

## 4.0.1

### Patch Changes

- aaedecf: The `functions.customDomains.register` tool now explains when an organization-owned project is required and which TXT record to publish before registration if DNS verification is enforced.
- Updated dependencies [aaedecf]
  - @neon/sdk@8.0.1
  - @neon/effect@0.6.1

## 4.0.0

### Major Changes

- cccecff: Add `step` to Loki range queries in `neon.logs.loki.queryRange({ step })` and the `logs.loki.queryRange` tool. `LokiQueryRangeResponse.data` is now a union of `streams` and `matrix` results, with histogram series typed as `LokiMetricSeries`; check `data.resultType` (`result.data.data.resultType` for tool results) before reading `stream` or `metric` labels.

### Patch Changes

- Updated dependencies [cccecff]
  - @neon/sdk@8.0.0
  - @neon/effect@0.6.0

## 3.4.2

### Patch Changes

- 1c5c5f9: `schema.describeTable` (`describe_table_schema` over MCP) now lists the indexes of a partitioned table and of a materialized view. It returned an empty `indexes` list for both.

## 3.4.1

### Patch Changes

- 885fcaa: `docs.get` (`get_doc`) throws `NeonClientError` without a request when the slug doesn't start with a letter or digit or contains anything other than letters, digits, `/`, `-`, `_` and `.`, such as a percent escape, `?`, `#` or whitespace. Such a slug used to change the requested URL, so the tool threw a plain `Error` on neon.com's 400 or 403, or returned a different page.

## 3.4.0

### Minor Changes

- aabbf16: `functions.deploy` accepts and returns `concurrency`, the per-instance WebSocket connection limit. On supported projects, you can change it without uploading a new bundle.

### Patch Changes

- Updated dependencies [aabbf16]
  - @neon/sdk@7.25.0

## 3.3.2

### Patch Changes

- 621f3d8: The `logs.loki.queryRange` tool description and `neon logs loki --help` now document `sum by (...) (count_over_time(...))` count queries and string metadata filters such as `{entity_type="pg_endpoint"} | log_source="postgres"`. The tool's output schema types the `matrix` that count queries return.

## 3.3.1

### Patch Changes

- 656893f: `queries.listSlow` (`list_slow_queries`) returns only statements that ran in the selected database. Before, it ranked statements from every database on the compute, so another database's queries could fill the result.

## 3.3.0

### Minor Changes

- 4eaacbb: Restore `config` on `functions.deploy` input and output schemas now that Functions config variables are enabled across Neon projects, and describe `environment` as write-only secret variables.

## 3.2.2

### Patch Changes

- Updated dependencies [bee0bd2]
  - @neon/sdk@7.24.1
  - @neon/effect@0.5.20

## 3.2.1

### Patch Changes

- bee0bd2: Clarify current log query and discovery choices in tool descriptions, input descriptions, and README.

## 3.2.0

### Minor Changes

- 02c4e8d: Pass `parent_lsn` or `parent_timestamp` to `branches.create` to recover data from a point within the parent's restore window. Omit both to branch from the latest data.

## 3.1.0

### Minor Changes

- 52fcea3: Publish MCP names `get_organization_spending_limit`, `set_organization_spending_limit`, and `disable_organization_spending_limit`. Extend organization spending-limit tools with observed usage and asynchronous enforcement status. New limits default to suspension when rollout is available; omitted enforcement preserves existing limits, including notification-only settings. Explicit false creates notifications only. Add a disable tool using the atomic bodyless POST endpoint to preserve the current amount or null and emails, including concurrent changes or deletion. Disabling requires server support and uses the SDK's standard HTTP 423/429/503 retries without retrying ambiguous network failures or using a legacy fallback. Limits save successfully before current-invoice usage is observed, retaining the amount and enabled setting. Enabled limits awaiting an evaluable current-invoice usage observation have null usage and observation time with pending limit and enforcement status until evaluation; new notification-only limits have limit status off. Existing unexpired blocks stay reached while usage is unavailable. Increases and disables need no fresh observation and retain existing recovery behavior, including safe increases using the last observation to stay active or await recovery acknowledgement. Validate integer cents without precision loss and retain monitoring-delay and storage-charge guidance.
- 77b736a: Add `postgres.roles.update` to switch a Postgres role between password and OIDC authentication, and refresh generated OpenAPI schemas and tool definitions.

### Patch Changes

- 52fcea3: Reduce MCP catalog size by omitting the protocol's default-false readOnlyHint from published annotations. Internal annotations, other advisory hints, and approval metadata are preserved.
- 52fcea3: Reduce MCP output-schema size by publishing simple nullable arrays with a shared items schema. Accepted output values and returned data are unchanged.
- 52fcea3: Keep spending-limit tool help within the MCP catalog budget by removing duplicated suspension defaults from the set-tool description. Input help and result notices retain the defaults, saved-mode preservation, and notifications-only guidance. Preserve unrelated organization help, including showing and storing one-time API keys.
- 52fcea3: Publish `delete_organization_spending_limit` using the existing admin-only spending-limit delete tool. Delete removes the threshold, suspension, and notification emails; use `disable_organization_spending_limit` to retain the threshold and emails. Delete requires approval and is unavailable in read-only mode.
- 52fcea3: Give generic Organization Admin guidance for organization permission denials across MCP tools. Reserve Organization Billing guidance for spending-limit denials.
- Updated dependencies [77b736a]
  - @neon/sdk@7.24.0
  - @neon/effect@0.5.19

## 3.0.0

### Major Changes

- c64f85c: `functions.deploy` omits `config` from its input and output schemas until Functions config variables reach GA, and describes `environment` as all environment variables. Projects with config variables enabled can still pass `config` through `@neon/sdk`'s `neon.functions.deploy`.

## 2.23.1

### Patch Changes

- 3864db3: `queryTuning.complete` now applies `suggested_sql_statements` one at a time, in order, outside a transaction, so `CREATE INDEX CONCURRENTLY` works. When one of several statements fails, the rest are skipped and the error says how many were already applied.
- Updated dependencies [7596337]
  - @neon/sdk@7.23.1
  - @neon/effect@0.5.18

## 2.23.0

### Minor Changes

- c3f03ac: The `consumption.perProjectV2` and `consumption.perBranchV2` tools take a `group_by` input (`model`) that splits AI Gateway metrics per model, and their results carry each value's `model`. `functions.deploy` accepts the `python314` runtime, and project settings add `postgres_telemetry_enabled`. `registerNeonTools` from `@neon/tools/mcp` no longer publishes the ±`Number.MAX_SAFE_INTEGER` bounds Zod adds to integer inputs; the tools still validate them.

### Patch Changes

- Updated dependencies [e05a45a]
- Updated dependencies [a494710]
- Updated dependencies [4b3e668]
- Updated dependencies [9149ca9]
- Updated dependencies [c3f03ac]
  - @neon/sdk@7.23.0
  - @neon/effect@0.5.17

## 2.22.1

### Patch Changes

- e3645e3: Regenerate schemas from the refreshed Neon OpenAPI spec; no tool input or output changed.
- e7f48be: A SQL statement still running when the SQL-over-HTTP request stops waiting for a response (300 seconds by default in Node) now throws `NeonClientError` saying Neon stopped it and to run longer statements over a direct Postgres connection, instead of a network error.
- 553e34e: When a mutation's wait for its operations times out, the error now names the project, branch, and compute, lists the operations still running, and says to wait for them to finish and check the current state before retrying.
- Updated dependencies [e3645e3]
- Updated dependencies [553e34e]
  - @neon/sdk@7.22.0
  - @neon/effect@0.5.16

## 2.22.0

### Minor Changes

- 3d6015a: `functions.deploy` takes a `config` input for config variables whose values the API returns, and `environment` now sets only write-only secret variables. Its output adds `secrets` and `config`. The `source` input of `logs.query` and `logs.fieldValues` accepts `ai_gateway`.

### Patch Changes

- b993df1: `resources.search` searches at most 20 projects at a time. It used to request every project of an organization at once, up to 1,200 open connections, which failed with `EMFILE` or `ECONNRESET` for accounts with many projects and broke other requests in the same process.
- Updated dependencies [3d6015a]
  - @neon/sdk@7.21.0
  - @neon/effect@0.5.15

## 2.21.5

### Patch Changes

- b53e694: `docs.get` (`get_doc`) rejects a slug that contains a NUL character with "Invalid doc slug: NUL characters are not allowed", reported as the caller's mistake. It used to send the request, get a 400 from neon.com, and fail as a server error.
- 6cc611d: Regenerate schemas from the refreshed Neon OpenAPI spec. `zUpdateNeonAuthWebhookConfigBody` in `@neon/tools/schemas` gains a description; no tool input or output changed.
- Updated dependencies [6cc611d]
  - @neon/sdk@7.20.0
  - @neon/effect@0.5.14

## 2.21.4

### Patch Changes

- 4aedb06: The `auth.users.create` tool description now says the created user has no password.
- 4fa7372: `database.inspect` rethrows the driver's `NeonDbError` when the connecting role cannot log in, instead of reporting it as an `InspectDiagnosticError`.
- f9fdf56: SQL tools return `date` and `timestamp` (without time zone) values, and arrays of them, as the text Postgres sends, such as `"2026-11-25"` and `"2026-11-25 10:00:00.123456"`. Before, they were ISO strings built in the host's time zone: `"2026-11-25T00:00:00.000Z"` on a UTC host and `"2026-11-25T08:00:00.000Z"` in America/Los_Angeles. `timestamptz` values are unchanged.
- Updated dependencies [de832d2]
  - @neon/sdk@7.19.1
  - @neon/effect@0.5.13

## 2.21.3

### Patch Changes

- Updated dependencies [6c4c05a]
  - @neon/sdk@7.19.0
  - @neon/effect@0.5.12

## 2.21.2

### Patch Changes

- ba136dc: Without `role_name` or a pinned role, the SQL tools and `postgres.connectionString` now reject a `database_name` the Neon API does not list on the branch, such as Neon's reserved `postgres`, with a `NeonClientError` that names the branch's databases and how to retry, instead of a bare 404 `database not found`.
- cae02f7: SQL tools now name the reason when the SQL endpoint sends no response (for example `ECONNRESET`) and keep the `fetch` failure as `cause`; `database.inspect` no longer reports this as an `InspectDiagnosticError`. `@neon/sdk` exports `describeTransportFailure`.
- ab8865e: `database.inspect` `vacuum-stats` applies the Postgres 18 `autovacuum_vacuum_max_threshold` cap, so `expect_autovacuum` no longer reads `no` on Postgres 18 and 19 for large tables that autovacuum is about to process. `database.inspect` `subscriptions` adds a `kind` field (`table` or `sequence`), because Postgres 19 subscriptions also sync sequences. For a sequence, `lsn` is the publisher sequence's page LSN, not replication progress. On Postgres 14 through 17, `vacuum-stats` output is unchanged and `subscriptions` only gains the `kind` field.
- Updated dependencies [8e50f04]
- Updated dependencies [cae02f7]
  - @neon/sdk@7.18.0
  - @neon/effect@0.5.11

## 2.21.1

### Patch Changes

- 9329f5b: When a mutation waits for its operations and one ends `failed`, `error`, or `cancelled`, the error now names the project the operation ran on, plus its branch and compute when it has them. It also says the change may be partly applied, and says to wait for the project's other operations to finish and check the current state before retrying.
- 36b5952: SQL tools no longer fail when a result holds a `date`, `timestamp`, or `timestamptz` later than a JavaScript Date can hold (after September 13, 275760). Those values, and `infinity` and `-infinity` (previously `null`), now come back as the text Postgres returns.
- Updated dependencies [9329f5b]
  - @neon/sdk@7.17.1
  - @neon/effect@0.5.10

## 2.21.0

### Minor Changes

- 489e3be: `consumption.perBranchV2` and `consumption.perProjectV2` list the `ai_gateway_*_tokens` and Object Storage metrics, and the spending limit tools describe the value as a notification threshold. `@neon/tools/schemas` exports `zGetRegionVpcEndpointServicesPath` and `zGetRegionVpcEndpointServicesQuery`.

### Patch Changes

- Updated dependencies [489e3be]
  - @neon/sdk@7.17.0
  - @neon/effect@0.5.9

## 2.20.1

### Patch Changes

- 28f6c28: `query_logs` now notes that Neon Auth records include the end user's IP address, user agent, and user ID, and asks agents not to echo them unless the user asks. `update_auth_logs_export` now says it is Managed Better Auth only and in beta, and says which enable errors to wait on and retry once.

## 2.20.0

### Minor Changes

- 6222fd0: Add `api.search` (`search_api`), which finds Neon API endpoints and their fields, and `api.call` (`call_api`), which sends one request to any Neon API path. `api.call` is not read-only safe, is withheld under `secrets: "none"`, and refuses Neon Auth routes under `secrets: "setup"`.

### Patch Changes

- Updated dependencies [6222fd0]
  - @neon/sdk@7.16.0
  - @neon/effect@0.5.8

## 2.19.0

### Minor Changes

- 3471479: `branches.delete` now resolves to the deleted `Branch`, or `null` when the project has no branch with that id, instead of `void`. The `branches.delete` tool (`delete_branch` on the Neon MCP server) returns the same value instead of `null` for every call.

### Patch Changes

- 2b8be49: Destructive tool descriptions now tell agents to run the tool when the user's own message asks for it and unambiguously identifies its target, and to ask first otherwise. Before, they said to always ask the user first, so agents stopped to ask before deleting a branch the user had just asked them to delete.
- 8aa3363: With `waitForReadiness`, `postgres.endpoints.create`, `update`, `start`, `suspend`, and `restart` now return the endpoint read after their operations finish, so `current_state`, `pending_state`, and `started_at` match a later `get`. The `create_postgres_endpoint`, `update_postgres_endpoint`, `start_postgres_endpoint`, `suspend_postgres_endpoint`, and `restart_postgres_endpoint` tools return that endpoint too.
- d4a1414: `queries.listSlow` and the `database.inspect` checks that need `pg_stat_statements` or `neon` now work when the extension is installed in a schema that is not on the role's `search_path`, instead of failing because Postgres cannot find the extension's view or functions. When the extension is missing, `queries.listSlow` now returns the same guidance as `database.inspect`: ask the user before running `CREATE EXTENSION IF NOT EXISTS <extension>;`.
- 9b9a539: `database.inspect` `outliers` and `calls`, `queries.listSlow`, and `neon inspect db outliers` and `calls` leave out the statements Neon runs on its own (compute setup as `cloud_admin`, and the session reset after each HTTP query) and the diagnostics' own SQL, so the rankings and the `prop_exec_time` shares cover your workload.
- Updated dependencies [3471479]
- Updated dependencies [8aa3363]
- Updated dependencies [bf0da21]
  - @neon/sdk@7.15.0
  - @neon/effect@0.5.7

## 2.18.0

### Minor Changes

- c693143: `postgres.dataApi.get` (`get_data_api` on the Neon MCP server) returns `{ enabled: false }` for a database without a Data API instead of throwing a 404 `NeonNotFoundError`, and adds `enabled: true` to a configured Data API's result. A missing branch or database still throws. TypeScript callers narrow on `enabled` before reading `url`.

### Patch Changes

- 23aa7d2: The `add_default_grants` input of `postgres.dataApi.create` now says the grants also cover tables the database owner creates later, that without the flag the Data API can read no table until you grant access, and that `anonymous` is never granted.
- e4556ed: `branches.describe` and the branch result of `resources.fetch` no longer list Neon's reserved `postgres` database. The Neon API never lists it, so `sql.run`, `database.inspect`, `queries.listSlow`, and the other SQL tools return 404 for it.
- ba66529: `docs.get` (the MCP server's `get_doc`) drops the agent skills note and feedback footer that neon.com adds to its markdown pages for agents browsing the site.
- 5692070: `list_incidents` and `neon incidents --help` now say that `updated_at` is when neonstatus.com last updated the overall status, not when the call fetched the page.
- d2f4c51: The `sql.run` description now says to send several statements one per call or through `sql.runTransaction`, since a `sql.run` call with more than one statement fails.
- 8fce12a: SQL tools and `postgres.connectionString` make one fewer Neon API request when `branch_id` is omitted and `database_name` is given with `role_name` or a pinned `postgresRole`.
- Updated dependencies [2fe06c0]
  - @neon/sdk@7.14.3
  - @neon/effect@0.5.6

## 2.17.3

### Patch Changes

- Updated dependencies [dfc9ebe]
  - @neon/sdk@7.14.2
  - @neon/effect@0.5.5

## 2.17.2

### Patch Changes

- 804880e: `branches.delete` with readiness polling on no longer throws `NeonOperationError` when a cleanup operation fails after the branch is already deleted. It reads the branch back and resolves on 404. Through `@neon/tools`, this also fixes the `delete_branch`, `migrations.complete`, and `queryTuning.complete` tools.
- Updated dependencies [804880e]
  - @neon/sdk@7.14.1
  - @neon/effect@0.5.4

## 2.17.1

### Patch Changes

- 8d6298e: `auth.webhooks.update`, `auth.emailProvider.update`, and `postgres.dataApi.create` now set `openWorldHint: true`, because they point Neon at an endpoint the caller chooses: a webhook URL, an SMTP host, or a JWKS URL. `realtime.enable` says that enabling turns on logical replication for the whole project for good and suspends every compute in it, and asks the agent to confirm with the user first. `branches.describe` says it is read-only and changes no data.

## 2.17.0

### Minor Changes

- 3f196cb: `credentials.create` takes `expires_at` and sends it to the API; omit it for a credential that never expires. `logs.query` and `logs.fieldValues` accept `source: "neon_auth"`, and their `source` input says it answers `404` `telemetry_not_enabled` while the project's Neon Auth logs are not enabled. `toMcpInputSchema`, and so `registerNeonTools`, now publish `pattern: "Z$"` instead of Zod's 256-character ISO date-time pattern next to `format: "date-time"`, so MCP `tools/list` input schemas change for every date-time input. The server still validates the full date-time format.

### Patch Changes

- 43f2678: In `@neon/tools/effect`, a mistake a tool reports itself, such as a missing doc page or table, a missing extension, or a read-only refusal, keeps the `NeonTools.<id>` span ok instead of failing it.
- Updated dependencies [3f196cb]
  - @neon/sdk@7.14.0
  - @neon/effect@0.5.3

## 2.16.0

### Minor Changes

- 80110a8: Every tool now reports `metadata.readOnlySafe`, and `readOnly: true` on `createNeonTools`, `createNeonTool`, or `execute` refuses the tools that are not read-only safe before they send a request. `tools` also accepts a predicate over tool metadata, such as `(tool) => tool.metadata.readOnlySafe`.
- 4cdccca: Tools return secrets as the API returns them. `secrets: "setup"` keeps only credentials Neon issues, such as connection strings and credential tokens, and `secrets: "none"` keeps none; hidden values read `"***redacted***"`. `metadata.secretOutputFields` lists each secret's path and kind. `auth.getConfig`, `auth.emailProvider.get`, `auth.emailProvider.update`, and `auth.plugins.get` no longer blank the SMTP password and OAuth client secrets by default, and `auth.getConfig`, `auth.emailProvider.get`, and `auth.plugins.get` now require approval.

## 2.15.0

### Minor Changes

- 3cbe4b6: Add `@neon/tools/effect`: `toEffectTools` runs Neon tools as Effects with tagged errors (`NeonToolInputError`, `NeonSqlError`, `NeonSqlConnectionError`, and `@neon/effect`'s SDK errors), interruption that cancels the call, a span per tool, and opt-in retries such as `retryReadOnlyNetworkFailures`. `effect` and `@neon/effect` are optional peer dependencies.
- b46f9d9: Every tool has an `outputSchema` describing its `data`, and `registerNeonTools` publishes it as the MCP `outputSchema` of `{ data }`, typed one level deep. The server rejects a successful result that does not match it. `@neon/tools/mcp` exports `toMcpOutputSchema` and `toMcpOutputJsonSchema`.

### Patch Changes

- Updated dependencies [210bf07]
  - @neon/effect@0.5.2

## 2.14.4

### Patch Changes

- a59b43e: `schema.describeTable` now lists every constraint for a role with only SELECT on the table, and includes `EXCLUDE` constraints. Mixed-case names such as `User`, `public.User`, and `Auth.User`, as `schema.listTables` returns them, now resolve; a name that could mean two tables, such as `User` when both `"User"` and `user` exist, fails and names both instead of describing one.

## 2.14.3

### Patch Changes

- 1c31581: `neon.snapshots.restore` and the `restore_snapshot` tool no longer finalize by default. Without `targetBranchId`, the API restores onto the snapshot's source branch, so the old default replaced that branch (often production) with the snapshot's data. A restore now stays a separate branch unless you pass `finalize: true`:

  ```ts
  await neon.snapshots.restore({ projectId, snapshotId, finalize: true });
  ```

  The tool descriptions now say that finalize replaces the target branch, and both `restore_snapshot` and `finalize_branch_restore` tell agents to ask the user first.

- Updated dependencies [1c31581]
  - @neon/sdk@7.13.1

## 2.14.2

### Patch Changes

- 6663f13: A `Buffer` in a tool result, such as a Postgres `bytea` column from `sql.run`, is serialized the way `JSON.stringify` does (`{ type: "Buffer", data: [...] }`) instead of as an object with numeric keys.

## 2.14.1

### Patch Changes

- d2ed118: `auth.getConfig` reports the branch's Neon Auth logs export setting as `logs_export`, or `null` where logs export is not available.

## 2.14.0

### Minor Changes

- 6015d7b: Export `inspectChecks`, the `database.inspect` check catalog with each check's scope, required extension, fields, and empty-result note. Restore description facts the 2.13.0 rewrite dropped, such as when `postgres.connectionString` fails and how `auth.oauthServer.update` treats `mcp`.

## 2.13.0

### Minor Changes

- 8dd1a76: Add custom tools for Neon Auth config, resource search and fetch, SQL (`sql.run`, `sql.runTransaction`, `sql.explain`, schema, branch describe, slow queries, `database.inspect`, migrations, query tuning), neon.com docs, and feedback; `customToolIds` lists them. Execution context gains `readOnly`, `postgresRole`, and `caller`, and `user.organizations` takes an optional `search` filter. Tool and input descriptions are rewritten, and a description that names another tool uses the name it publishes under after `names` and `name`; host `descriptions` can write `{{selector}}` for the same. `postgres.connectionString` no longer fails on an ambiguous database or role; it resolves to neondb or the first database and its owner, like the SQL tools.

## 2.12.0

### Minor Changes

- bc669f5: Add `neon.auth.logsExport.update({ projectId, branchId, enabled })` and the `auth.logsExport.update` tool, which turn the export of Neon Auth events to Neon Platform logs on or off for a branch. `@neon/sdk/raw` gains `updateNeonAuthLogsExport`. The refreshed spec also adds `discord` to `NeonAuthOauthProviderId` and `logs_export` to `NeonAuthPluginConfigs`.

### Patch Changes

- Updated dependencies [bc669f5]
  - @neon/sdk@7.13.0

## 2.11.0

### Minor Changes

- 3046aec: Add Neon incident reporting from neonstatus.com: `listNeonIncidents()` and `neon.incidents.list()` in `@neon/sdk` (also on the `@neon/effect` client), the `list_incidents` tool (`incidents.list`) in `@neon/tools`, and the `neon incidents` command. None of them need a Neon credential.

### Patch Changes

- Updated dependencies [3046aec]
  - @neon/sdk@7.12.0

## 2.10.0

### Minor Changes

- 53516b8: Add the `logs.loki.queryRange` tool (`query_range_logs_loki`), a read-only LogQL range query that returns Loki's response. Label discovery stays on `logs.fields` and `logs.fieldValues`.

### Patch Changes

- Updated dependencies [53516b8]
  - @neon/sdk@7.11.0

## 2.9.0

### Minor Changes

- 7700352: Every tool input now has a description in its JSON Schema: the first sentence of the OpenAPI description, or handwritten copy where the spec has none.

## 2.8.0

### Minor Changes

- a564258: Add Neon Auth branch settings to `neon.auth`: `allowLocalhost.get|update`, `emailAndPassword.get|update`, `emailProvider.get|update|sendTest`, `plugins.get`, `plugins.magicLink.update`, `plugins.organization.update`, `plugins.phoneNumber.get|update`, and `webhooks.get|update`, with matching `auth.*` tools. The email provider and plugins tools return the SMTP password and OAuth client secrets as `""`.

### Patch Changes

- Updated dependencies [a564258]
  - @neon/sdk@7.10.0

## 2.7.0

### Minor Changes

- 30e938a: Add `neon.organizations`: `get`, `members.list|get|update|remove`, `invitations.list|create`, `spendingLimit.get|set|delete`, and `apiKeys.list|create|revoke` for organization API keys. Every method takes `orgId` and defaults to the client's `orgId`. `@neon/tools` publishes them as `organizations.*` tools, with approval required for every write, and `@neon/effect` streams `organizations.members.list`.

### Patch Changes

- Updated dependencies [30e938a]
  - @neon/sdk@7.9.0

## 2.6.2

### Patch Changes

- Updated dependencies [9288206]
  - @neon/sdk@7.8.2

## 2.6.1

### Patch Changes

- 891072b: Refresh the vendored OpenAPI spec. The Neon Auth email and password config gains `revoke_sessions_on_password_reset`, which revokes all of a user's sessions when their password is reset, and `zUpdateNeonAuthEmailAndPasswordConfigBody` in `@neon/tools/schemas` accepts it.
- Updated dependencies [891072b]
  - @neon/sdk@7.8.1

## 2.6.0

### Minor Changes

- f4b216f: Create read-only and read-write Postgres roles. `neon.postgres.roles.create` and the `postgres.roles.create` tool take `access: "read_only" | "read_write"` with an optional `databaseName` and `schemas`, and `neon roles create` takes `--access`, `--database`, and `--schema`. Without `access`, roles are still created by the Neon API and join `neon_superuser`, as before.

### Patch Changes

- Updated dependencies [f4b216f]
  - @neon/sdk@7.8.0

## 2.5.2

### Patch Changes

- Updated dependencies [9b8d302]
  - @neon/sdk@7.7.0

## 2.5.1

### Patch Changes

- 207d650: Refresh the vendored OpenAPI spec. Neon Auth OAuth providers now include `apple`, and the OAuth provider types gain `apple_team_id`, `apple_key_id` and `microsoft_tenant_id`.
- Updated dependencies [207d650]
  - @neon/sdk@7.6.1

## 2.5.0

### Minor Changes

- d7b777c: Add `neon.auth.oauthServer.get|update` for the Neon Auth OAuth provider plugin (OAuth 2.1 authorization server, including MCP) and `neon.auth.oauthClients.list|get|create|update|delete|rotateSecret` for its OAuth clients, with matching `auth.oauthServer.*` and `auth.oauthClients.*` tools.

### Patch Changes

- Updated dependencies [d7b777c]
  - @neon/sdk@7.6.0

## 2.4.0

### Minor Changes

- c745d8e: Add `neon.projects.count()`, which returns the number of active projects in the organization without paging through `projects.list()` (`GET /projects/count`, beta). It takes `{ org_id? }` and defaults to the client's `orgId`. `@neon/tools` publishes it as the `projects.count` selector (`count_projects`), and `@neon/effect` exposes it as an `Effect<number>`.
- d23ace5: Add `countProjects` (`GET /projects/count`, beta) from the live Neon API spec: it returns `{ count }` for the active projects in an organization without paging through them. It is in `@neon/sdk/raw`, and `@neon/tools/schemas` exports its `zCountProjectsQuery` schema. The consumption history metric docs now list the Neon Functions metrics (`functions_active_capacity_microseconds`, `functions_waiting_capacity_microseconds`, `functions_invocations`, `functions_egress_bytes`).

### Patch Changes

- Updated dependencies [c745d8e]
- Updated dependencies [d23ace5]
  - @neon/sdk@7.5.0

## 2.3.0

### Minor Changes

- cb6a151: Refresh the vendored Neon API spec for Neon Auth OAuth provider MCP settings. `NeonAuthOAuthProviderMcp` and `NeonAuthOAuthProviderMcpUpdate` gain `client_id_metadata_documents`, which controls whether MCP clients may identify themselves with an https Client ID Metadata Document (CIMD) URL. `dynamic_registration` is now documented as legacy and defaults to `false`. The `@neon/tools/schemas` request schemas accept the new field.

### Patch Changes

- Updated dependencies [8b0e72b]
- Updated dependencies [cb6a151]
  - @neon/sdk@7.4.0

## 2.2.0

### Minor Changes

- 0cee585: Add the Neon Auth OAuth provider endpoints from the latest Neon API spec. `@neon/sdk/raw` gains `getNeonAuthOAuthProviderPlugin`, `updateNeonAuthOAuthProviderPlugin`, and `listNeonAuthOAuthClients` / `createNeonAuthOAuthClient` / `getNeonAuthOAuthClient` / `updateNeonAuthOAuthClient` / `deleteNeonAuthOAuthClient` / `rotateNeonAuthOAuthClientSecret`; `@neon/tools/schemas` gains their request schemas.
- e0eed3d: Publish `realtime.secret` as a tool. It returns the branch's Realtime secret and requires approval.

### Patch Changes

- 8ac70da: Raise the `zod` dependency range to `^4.5.4`.
- Updated dependencies [0cee585]
  - @neon/sdk@7.3.0

## 2.1.0

### Minor Changes

- 5f572b6: Add `neon.realtime` with `get`, `enable`, `disable`, `secret`, and `rotateSecret` for branch Realtime. `enable` waits until the change is applied by default; `disable` and `rotateSecret` wait with `waitForReadiness: true`. `@neon/tools` publishes `realtime.get`, `realtime.enable`, `realtime.disable`, and `realtime.rotateSecret` as tools, which wait for the change; `realtime.secret` is not a tool.

### Patch Changes

- Updated dependencies [5f572b6]
  - @neon/sdk@7.2.0

## 2.0.3

### Patch Changes

- Updated dependencies [025988c]
  - @neon/sdk@7.1.0

## 2.0.2

### Patch Changes

- Updated dependencies [d1ddfe5]
  - @neon/sdk@7.0.1

## 2.0.1

### Patch Changes

- d644995: Mark public-capable object storage bucket creation as open-world.

## 2.0.0

### Major Changes

- add1b82: Remove snapshot slugs. The Management API no longer accepts or returns `slug`, so `snapshots.create({ slug })` and `Snapshot.slug` (SDK, tools) and `neon snapshots create --slug` (CLI) are gone; snapshots resolve by id or unique name.

### Patch Changes

- Updated dependencies [add1b82]
  - @neon/sdk@7.0.0

## 1.5.2

### Patch Changes

- Updated dependencies [68e59c2]
  - @neon/sdk@6.1.2

## 1.5.1

### Patch Changes

- Updated dependencies [7e1b4d2]
  - @neon/sdk@6.1.1

## 1.5.0

### Minor Changes

- 5f8ac0a: Support an optional snapshot slug when creating snapshots, and expose the slug on snapshot results.

### Patch Changes

- Updated dependencies [5f8ac0a]
  - @neon/sdk@6.1.0

## 1.4.0

### Minor Changes

- 345568a: `triggers.create` and `triggers.update` accept `storage_object_created` bodies. Generated trigger schemas include both kinds.

### Patch Changes

- Updated dependencies [345568a]
  - @neon/sdk@6.0.0

## 1.3.4

### Patch Changes

- b9907b8: Change ergonomic SDK resource methods to accept one flat named parameter object followed by optional call options. Update tools to bind the new method shapes while preserving their published input schemas.
- Updated dependencies [b9907b8]
  - @neon/sdk@5.0.0

## 1.3.3

### Patch Changes

- Updated dependencies [ad78f8b]
  - @neon/sdk@4.2.0

## 1.3.2

### Patch Changes

- 54f8e9a: Eve `abortSignal` is optional.

## 1.3.1

### Patch Changes

- 1c632b8: MCP tool failures include `name`, `kind`, `status`/`code`, `source`, `timeoutMs`, `requestId`, `reason`, and `operationId` when the thrown error has them.

## 1.3.0

### Minor Changes

- 0d4dd06: Wrap Function triggers (`neon.triggers`) and credential reveal/rotate. Create input scopes stay `CredentialScope`; responses now type `GrantedCredentialScope[]`. Branch delete no longer accepts `hard_delete`. `@neon/tools/schemas` no longer exports `zDeleteProjectBranchQuery`.

### Patch Changes

- fb83cc4: Object-list failures throw `NeonClientError`.
- Updated dependencies [0d4dd06]
  - @neon/sdk@4.1.0

## 1.2.2

### Patch Changes

- Updated dependencies [bb909d2]
- Updated dependencies [640adad]
- Updated dependencies [86baf96]
- Updated dependencies [fae6ba7]
- Updated dependencies [df4dfc2]
- Updated dependencies [780119e]
  - @neon/sdk@4.0.0

## 1.2.1

### Patch Changes

- `collectPages` now consumes the bare page / item array that a throwing SDK client returns from `Paginated.page()` and `.all()`, instead of unwrapping a `{ data, error }` envelope.
- Updated dependencies [9ac65e5]
- Updated dependencies [ed53d40]
- Updated dependencies [0474691]
- Updated dependencies [79494fe]
  - @neon/sdk@3.2.0

## 1.2.0

### Minor Changes

- ba16d4d: List, register, and delete branch custom domains on the SDK, tools, and CLI. v1 points a domain at a function.

### Patch Changes

- Updated dependencies [ba16d4d]
  - @neon/sdk@3.1.0

## 1.1.1

### Patch Changes

- 0c29080: Management API tools now publish `openWorldHint: false`. They operate on the authenticated Neon account. Operations that send or schedule mail stay `true`.

## 1.1.0

### Minor Changes

- f218eb7: Generated tool descriptions are the OpenAPI first sentence. Generated Zod has no OpenAPI field essays. MCP 2 keeps handwritten `.describe()` copy and drops `$schema`.

## 1.0.0

### Major Changes

- 4211669: `branches.create` attaches a read-write endpoint by default; pass `noCompute: true` (tools: `no_compute`) to skip it. `createWithCompute` is now `createAndConnect`. `create` returns the resource without a connection string; `createAndConnect` returns a URI.

### Patch Changes

- Updated dependencies [4211669]
  - @neon/sdk@3.0.0

## 0.8.0

### Minor Changes

- 9b322e7: Add `branches.resetFromParent` and `branches.compareSchema` to the SDK and as tools (`reset_from_parent_branches`, `compare_schema_branches`).

### Patch Changes

- Updated dependencies [9b322e7]
  - @neon/sdk@2.3.0

## 0.7.0

### Minor Changes

- 8a86bb3: Published tool ids are now the last SDK-path segment, then the resource, in snake_case (`projects.list` → `list_projects`, `postgres.connectionString` → `connection_string_postgres`). Hosts that need a historical name still pass `names`. A `descriptions` map keyed by the old published id no longer matches.

## 0.6.0

### Minor Changes

- c41fae7: `createNeonTools` now selects `@neon/sdk` methods by path (`tools: ["projects.list"]`). Operation-backed writes wait for readiness. `operations` and `workflows` selectors are removed.

## 0.5.0

### Minor Changes

- 93b93dc: `sendNeonAuthEmailProviderTest` is now on the generated raw client and in `@neon/tools`. It tests a branch's saved email provider without re-supplying the SMTP password. `sendNeonAuthTestEmail` is deprecated but still available for unsaved full SMTP configs.

### Patch Changes

- Updated dependencies [93b93dc]
  - @neon/sdk@2.2.0

## 0.4.0

### Minor Changes

- 6a31d50: `createNeonTools` accepts a `workflows` array that exposes `@neon/sdk` methods as `createBranchWithCompute` and `createProjectAndConnect`. Those tools attach compute, wait for readiness, and return a connection string. `CreateNeonToolsOptions` is a type alias, so an `interface` cannot extend it; `createNeonTools`'s first type argument is the options object.

## 0.3.0

### Minor Changes

- 7cf9afd: Generated tools take flat arguments instead of an OpenAPI path/query/body envelope. `create_project` takes `{ name, region_id, org_id, ... }`. `name` and `names` rename the published tool id.

## 0.2.0

### Minor Changes

- 5c57d00: Email-server GET responses now use `StandardEmailServerResponse` / `NeonAuthEmailServerConfigResponse`. `StandardEmailServer` is the write shape and its fields are optional, so a Better Auth project can send a partial update. A Stack Auth project still needs all six fields or the API returns 400. Code that read `host` (or the other five fields) off `StandardEmailServer` should switch the annotation to `StandardEmailServerResponse`.

### Patch Changes

- Updated dependencies [5c57d00]
  - @neon/sdk@2.1.0

## 0.1.0

### Minor Changes

- 2bb6dcf: Add generated, type-safe agent tools for every Neon Management API operation, with adapters for MCP, Eve, and Mastra. Tools authenticate with a Bearer credential: a Neon API key or a Neon OAuth access token.
- 2bb6dcf: Add optional description overrides, an execute hook for host tracking, and project/branch path injection on generated tools.
