import {
	listNeonIncidents,
	NEON_STATUS_API_URL,
	NeonNotFoundError,
} from "@neon/sdk";
import * as z from "zod";
import * as output from "../../generated/output.gen.js";
import { decodeBase64 } from "../binary.js";
import { callApiTool, searchApiTool } from "../custom/api.js";
import { getAuthConfigTool } from "../custom/auth-config.js";
import { getDocTool, searchDocsTool } from "../custom/docs.js";
import { sendFeedbackTool } from "../custom/feedback.js";
import { fetchResourceTool } from "../custom/fetch.js";
import { userOrganizationsTool } from "../custom/organizations.js";
import { searchResourcesTool } from "../custom/resources.js";
import { describeBranchTool } from "../custom/sql/describe-branch.js";
import { inspectDatabaseTool } from "../custom/sql/inspect/inspect.js";
import {
	completeMigrationTool,
	prepareMigrationTool,
} from "../custom/sql/migrations.js";
import {
	completeQueryTuningTool,
	prepareQueryTuningTool,
} from "../custom/sql/query-tuning.js";
import {
	explainSqlTool,
	runSqlTool,
	runSqlTransactionTool,
} from "../custom/sql/run.js";
import { describeTableTool, listTablesTool } from "../custom/sql/schema.js";
import { listSlowQueriesTool } from "../custom/sql/slow-queries.js";
import {
	type NeonTool,
	type NeonToolExecutionContext,
	toolMetadata,
} from "../operation.js";
import { toToolResult } from "../result.js";
import {
	bindTool,
	collectObjectList,
	collectPages,
	fromGenerated,
	publishedId,
	type ToolClientOptions,
} from "./bind.js";
import {
	compareSchemaTool,
	connectionStringTool,
	createBranchAndConnectTool,
	createBranchTool,
	createProjectAndConnectTool,
	createProjectTool,
	createRoleTool,
	getDefaultTool,
	lokiQueryRangeTool,
	resetFromParentTool,
	restoreSnapshotTool,
	setScheduleTool,
} from "./composed.js";
import type { NeonToolId } from "./ids.js";

const logReadAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

const listIncidentsInputSchema = z.strictObject({});

// Reads a public status page, so it takes no credential and ignores one if passed.
const listIncidentsOutputSchema = z.looseObject({
	status: z
		.string()
		.describe("Overall status: operational, degraded, or outage."),
	updated_at: z
		.string()
		.describe(
			"When neonstatus.com last updated the overall status, not when this call fetched it.",
		),
	status_page_url: z.string(),
	incidents: z
		.array(
			z.looseObject({
				id: z.string(),
				name: z.string(),
				state: z.string(),
				status: z.string(),
				started_at: z.string(),
				updated_at: z.string(),
				latest_update: z.string(),
				components: z.array(z.string()),
				regions: z.array(z.string()),
				url: z.string(),
			}),
		)
		.describe("Open incidents."),
	maintenance: z
		.array(
			z.looseObject({
				id: z.string(),
				name: z.string(),
				state: z.string(),
				planned_start: z.string(),
				planned_end: z.string(),
				latest_update: z.string(),
				components: z.array(z.string()),
				regions: z.array(z.string()),
				url: z.string(),
			}),
		)
		.describe("Active maintenance first, then upcoming."),
	affected_components: z
		.array(
			z.looseObject({
				name: z.string(),
				status: z.string(),
				regions: z.array(z.string()),
			}),
		)
		.describe("Components that are not operational."),
});

const listIncidentsTool = (options: ToolClientOptions) =>
	({
		operationId: "incidents.list",
		id: publishedId("incidents.list"),
		title: "List Neon incidents",
		description:
			"Lists open Neon incidents and maintenance from neonstatus.com and the affected components and regions. Needs no credentials. Fetches the page on every call; updated_at is when neonstatus.com last updated the overall status, not when this call fetched it. Call it when Neon requests fail unexpectedly or the user asks whether Neon is down.",
		inputSchema: listIncidentsInputSchema,
		outputSchema: listIncidentsOutputSchema,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		},
		requiresApproval: false,
		metadata: toolMetadata({
			method: "GET",
			readOnlySafe: true,
			path: NEON_STATUS_API_URL,
			stability: "stable",
			deprecated: false,
			tags: ["Status"],
		}),
		async execute(input: unknown, context?: NeonToolExecutionContext) {
			await listIncidentsInputSchema.parseAsync(input);
			return toToolResult(
				await listNeonIncidents({
					...(options.fetch === undefined
						? {}
						: { fetch: options.fetch }),
					...(context?.signal === undefined
						? {}
						: { signal: context.signal }),
				}),
			);
		},
	}) satisfies NeonTool<typeof listIncidentsInputSchema, "list_incidents">;

export type ToolFactory = (typeof toolFactories)[NeonToolId];

export const toolFactories = {
	"projects.list": (options) =>
		fromGenerated(options, {
			id: "projects.list",
			generated: "listProjects",
			output: z.array(output.ProjectListItem),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.projects.list(
						{
							limit: input.limit,
							search: input.search,
							org_id: input.org_id,
							timeout: input.timeout,
							recoverable: input.recoverable,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"projects.count": (options) =>
		fromGenerated(options, {
			id: "projects.count",
			generated: "countProjects",
			output: output.ProjectsCountResponse.shape.count,
			run: (neon, input, signal) =>
				neon.projects.count({ org_id: input.org_id }, { signal }),
		}),
	"projects.get": (options) =>
		fromGenerated(options, {
			id: "projects.get",
			generated: "getProject",
			output: output.Project,
			run: (neon, input, signal) =>
				neon.projects.get({ projectId: input.project_id }, { signal }),
		}),
	"projects.create": createProjectTool,
	"projects.createAndConnect": createProjectAndConnectTool,
	"projects.update": (options) =>
		fromGenerated(options, {
			id: "projects.update",
			generated: "updateProject",
			output: output.Project,
			run: (neon, input, signal) =>
				neon.projects.update(
					{
						projectId: input.project_id,
						settings: input.settings,
						name: input.name,
						default_endpoint_settings:
							input.default_endpoint_settings,
						history_retention_seconds:
							input.history_retention_seconds,
					},
					{ signal },
				),
		}),
	"projects.delete": (options) =>
		fromGenerated(options, {
			id: "projects.delete",
			generated: "deleteProject",
			output: output.Project,
			run: (neon, input, signal) =>
				neon.projects.delete(
					{ projectId: input.project_id },
					{ signal },
				),
		}),
	"projects.recover": (options) =>
		fromGenerated(options, {
			id: "projects.recover",
			generated: "recoverProject",
			output: output.Project,
			run: (neon, input, signal) =>
				neon.projects.recover(
					{ projectId: input.project_id },
					{ signal },
				),
		}),
	"projects.transfer": (options) =>
		fromGenerated(options, {
			id: "projects.transfer",
			generated: "transferProjectsFromOrgToOrg",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.projects.transfer(
					{
						fromOrgId: input.source_org_id,
						toOrgId: input.destination_org_id,
						projectIds: input.project_ids,
					},
					{ signal },
				),
		}),
	"projects.transferFromUser": (options) =>
		fromGenerated(options, {
			id: "projects.transferFromUser",
			generated: "transferProjectsFromUserToOrg",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.projects.transferFromUser(
					{
						toOrgId: input.destination_org_id,
						projectIds: input.project_ids,
					},
					{ signal },
				),
		}),
	"projects.permissions.list": (options) =>
		fromGenerated(options, {
			id: "projects.permissions.list",
			generated: "listProjectPermissions",
			output: output.ProjectPermissions.shape.project_permissions,
			run: (neon, input, signal) =>
				neon.projects.permissions.list(
					{ projectId: input.project_id },
					{ signal },
				),
		}),
	"projects.permissions.grant": (options) =>
		fromGenerated(options, {
			id: "projects.permissions.grant",
			generated: "grantPermissionToProject",
			output: output.ProjectPermission,
			run: (neon, input, signal) =>
				neon.projects.permissions.grant(
					{ projectId: input.project_id, email: input.email },
					{
						signal,
					},
				),
		}),
	"projects.permissions.revoke": (options) =>
		fromGenerated(options, {
			id: "projects.permissions.revoke",
			generated: "revokePermissionFromProject",
			output: output.ProjectPermission,
			run: (neon, input, signal) =>
				neon.projects.permissions.revoke(
					{
						projectId: input.project_id,
						permissionId: input.permission_id,
					},
					{ signal },
				),
		}),
	"projects.members.list": (options) =>
		fromGenerated(options, {
			id: "projects.members.list",
			generated: "listProjectMembers",
			output: z.array(output.ProjectMember),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.projects.members.list(
						{ projectId: input.project_id, limit: input.limit },
						{ signal },
					),
					input.limit,
				),
		}),
	"projects.members.setRole": (options) =>
		fromGenerated(options, {
			id: "projects.members.setRole",
			generated: "setProjectMemberRole",
			output: output.ProjectMemberRoleResponse,
			run: (neon, input, signal) =>
				neon.projects.members.setRole(
					{
						projectId: input.project_id,
						memberId: input.member_id,
						role: input.role,
						...(input.confirm_self_demotion
							? { confirmSelfDemotion: true }
							: {}),
					},
					{ signal },
				),
		}),
	"projects.members.removeRole": (options) =>
		fromGenerated(options, {
			id: "projects.members.removeRole",
			generated: "removeProjectMemberRole",
			output: output.ProjectMemberRoleResponse,
			run: (neon, input, signal) =>
				neon.projects.members.removeRole(
					{
						projectId: input.project_id,
						memberId: input.member_id,
						...(input.confirm_self_lockout
							? { confirmSelfLockout: true }
							: {}),
					},
					{ signal },
				),
		}),
	"branches.list": (options) =>
		fromGenerated(options, {
			id: "branches.list",
			generated: "listProjectBranches",
			output: z.array(output.Branch),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.branches.list(
						{
							projectId: input.project_id,
							search: input.search,
							sort_by: input.sort_by,
							sort_order: input.sort_order,
							limit: input.limit,
							include_deleted: input.include_deleted,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"branches.get": (options) =>
		fromGenerated(options, {
			id: "branches.get",
			generated: "getProjectBranch",
			output: output.Branch,
			run: (neon, input, signal) =>
				neon.branches.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"branches.create": createBranchTool,
	"branches.createAndConnect": createBranchAndConnectTool,
	"branches.update": (options) =>
		fromGenerated(options, {
			id: "branches.update",
			generated: "updateProjectBranch",
			output: output.Branch,
			run: (neon, input, signal) =>
				neon.branches.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
						protected: input.protected,
						expires_at: input.expires_at,
					},
					{ signal },
				),
		}),
	"branches.delete": (options) =>
		fromGenerated(options, {
			id: "branches.delete",
			generated: "deleteProjectBranch",
			output: output.Branch.nullable(),
			run: (neon, input, signal) =>
				neon.branches.delete(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"branches.getDefault": getDefaultTool,
	"branches.setDefault": (options) =>
		fromGenerated(options, {
			id: "branches.setDefault",
			generated: "setDefaultProjectBranch",
			output: output.Branch,
			run: (neon, input, signal) =>
				neon.branches.setDefault(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"branches.resetFromParent": resetFromParentTool,
	"branches.compareSchema": compareSchemaTool,
	"branches.finalizeRestore": (options) =>
		fromGenerated(options, {
			id: "branches.finalizeRestore",
			generated: "finalizeRestoreBranch",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.branches.finalizeRestore(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
					},
					{ signal },
				),
		}),
	"postgres.connectionString": connectionStringTool,
	"postgres.endpoints.list": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.list",
			generated: "listProjectEndpoints",
			output: output.EndpointsResponse.shape.endpoints,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.list(
					{ projectId: input.project_id },
					{ signal },
				),
		}),
	"postgres.endpoints.listByBranch": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.listByBranch",
			generated: "listProjectBranchEndpoints",
			output: output.EndpointsResponse.shape.endpoints,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.listByBranch(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"postgres.endpoints.get": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.get",
			generated: "getProjectEndpoint",
			output: output.Endpoint,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.get(
					{
						projectId: input.project_id,
						endpointId: input.endpoint_id,
					},
					{ signal },
				),
		}),
	"postgres.endpoints.create": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.create",
			generated: "createProjectEndpoint",
			output: output.Endpoint,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.create(
					{
						projectId: input.project_id,
						branch_id: input.branch_id,
						region_id: input.region_id,
						type: input.type,
						settings: input.settings,
						autoscaling_limit_min_cu:
							input.autoscaling_limit_min_cu,
						autoscaling_limit_max_cu:
							input.autoscaling_limit_max_cu,
						provisioner: input.provisioner,
						pooler_enabled: input.pooler_enabled,
						pooler_mode: input.pooler_mode,
						disabled: input.disabled,
						passwordless_access: input.passwordless_access,
						suspend_timeout_seconds: input.suspend_timeout_seconds,
						name: input.name,
					},
					{ signal },
				),
		}),
	"postgres.endpoints.update": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.update",
			generated: "updateProjectEndpoint",
			output: output.Endpoint,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.update(
					{
						projectId: input.project_id,
						endpointId: input.endpoint_id,
						branch_id: input.branch_id,
						autoscaling_limit_min_cu:
							input.autoscaling_limit_min_cu,
						autoscaling_limit_max_cu:
							input.autoscaling_limit_max_cu,
						provisioner: input.provisioner,
						settings: input.settings,
						pooler_enabled: input.pooler_enabled,
						pooler_mode: input.pooler_mode,
						disabled: input.disabled,
						passwordless_access: input.passwordless_access,
						suspend_timeout_seconds: input.suspend_timeout_seconds,
						name: input.name,
					},
					{ signal },
				),
		}),
	"postgres.endpoints.delete": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.delete",
			generated: "deleteProjectEndpoint",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.postgres.endpoints.delete(
					{
						projectId: input.project_id,
						endpointId: input.endpoint_id,
					},
					{ signal },
				),
		}),
	"postgres.endpoints.start": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.start",
			generated: "startProjectEndpoint",
			output: output.Endpoint,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.start(
					{
						projectId: input.project_id,
						endpointId: input.endpoint_id,
					},
					{ signal },
				),
		}),
	"postgres.endpoints.suspend": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.suspend",
			generated: "suspendProjectEndpoint",
			output: output.Endpoint,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.suspend(
					{
						projectId: input.project_id,
						endpointId: input.endpoint_id,
					},
					{ signal },
				),
		}),
	"postgres.endpoints.restart": (options) =>
		fromGenerated(options, {
			id: "postgres.endpoints.restart",
			generated: "restartProjectEndpoint",
			output: output.Endpoint,
			run: (neon, input, signal) =>
				neon.postgres.endpoints.restart(
					{
						projectId: input.project_id,
						endpointId: input.endpoint_id,
					},
					{ signal },
				),
		}),
	"postgres.roles.list": (options) =>
		fromGenerated(options, {
			id: "postgres.roles.list",
			generated: "listProjectBranchRoles",
			output: output.RolesResponse.shape.roles,
			secretOutputFields: [{ path: "$[*].password", kind: "setup" }],
			run: (neon, input, signal) =>
				neon.postgres.roles.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"postgres.roles.get": (options) =>
		fromGenerated(options, {
			id: "postgres.roles.get",
			generated: "getProjectBranchRole",
			output: output.Role,
			secretOutputFields: [{ path: "$.password", kind: "setup" }],
			run: (neon, input, signal) =>
				neon.postgres.roles.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						roleName: input.role_name,
					},
					{ signal },
				),
		}),
	"postgres.roles.create": createRoleTool,
	"postgres.roles.update": (options) =>
		fromGenerated(options, {
			id: "postgres.roles.update",
			generated: "updateProjectBranchRole",
			output: output.Role,
			secretOutputFields: [{ path: "$.password", kind: "setup" }],
			returnsOnlySecrets: true,
			run: (neon, input, signal) =>
				neon.postgres.roles.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						roleName: input.role_name,
						type: input.type,
						idempotencyKey: input["X-Neon-Idempotency-Key"],
					},
					{ signal },
				),
		}),
	"postgres.roles.delete": (options) =>
		fromGenerated(options, {
			id: "postgres.roles.delete",
			generated: "deleteProjectBranchRole",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.postgres.roles.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						roleName: input.role_name,
					},
					{ signal },
				),
		}),
	"postgres.roles.resetPassword": (options) =>
		fromGenerated(options, {
			id: "postgres.roles.resetPassword",
			generated: "resetProjectBranchRolePassword",
			output: output.Role,
			secretOutputFields: [{ path: "$.password", kind: "setup" }],
			returnsOnlySecrets: true,
			run: (neon, input, signal) =>
				neon.postgres.roles.resetPassword(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						roleName: input.role_name,
					},
					{ signal },
				),
		}),
	"postgres.databases.list": (options) =>
		fromGenerated(options, {
			id: "postgres.databases.list",
			generated: "listProjectBranchDatabases",
			output: output.DatabasesResponse.shape.databases,
			run: (neon, input, signal) =>
				neon.postgres.databases.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"postgres.databases.get": (options) =>
		fromGenerated(options, {
			id: "postgres.databases.get",
			generated: "getProjectBranchDatabase",
			output: output.Database,
			run: (neon, input, signal) =>
				neon.postgres.databases.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						databaseName: input.database_name,
					},
					{ signal },
				),
		}),
	"postgres.databases.create": (options) =>
		fromGenerated(options, {
			id: "postgres.databases.create",
			generated: "createProjectBranchDatabase",
			output: output.Database,
			run: (neon, input, signal) =>
				neon.postgres.databases.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
						owner_name: input.owner_name,
					},
					{ signal },
				),
		}),
	"postgres.databases.update": (options) =>
		fromGenerated(options, {
			id: "postgres.databases.update",
			generated: "updateProjectBranchDatabase",
			output: output.Database,
			run: (neon, input, signal) =>
				neon.postgres.databases.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						databaseName: input.database_name,
						name: input.name,
						owner_name: input.owner_name,
					},
					{ signal },
				),
		}),
	"postgres.databases.delete": (options) =>
		fromGenerated(options, {
			id: "postgres.databases.delete",
			generated: "deleteProjectBranchDatabase",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.postgres.databases.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						databaseName: input.database_name,
					},
					{ signal },
				),
		}),
	"postgres.dataApi.get": (options) =>
		fromGenerated(options, {
			id: "postgres.dataApi.get",
			generated: "getProjectBranchDataAPI",
			output: z.union([
				output.DataAPIReponse.extend({ enabled: z.literal(true) }),
				z.looseObject({ enabled: z.literal(false) }),
			]),
			run: async (neon, input, signal) => {
				try {
					const dataApi = await neon.postgres.dataApi.get(
						{
							projectId: input.project_id,
							branchId: input.branch_id,
							databaseName: input.database_name,
						},
						{ signal },
					);
					return { ...dataApi, enabled: true as const };
				} catch (error) {
					// A missing branch or database is also a 404 with an empty code; only the message tells them apart.
					if (
						error instanceof NeonNotFoundError &&
						/^data api not found$/i.test(error.message)
					) {
						return { enabled: false as const };
					}
					throw error;
				}
			},
		}),
	"postgres.dataApi.create": (options) =>
		fromGenerated(options, {
			id: "postgres.dataApi.create",
			generated: "createProjectBranchDataAPI",
			output: output.DataAPICreateResponse,
			run: (neon, input, signal) =>
				neon.postgres.dataApi.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						databaseName: input.database_name,
						auth_provider: input.auth_provider,
						jwks_url: input.jwks_url,
						provider_name: input.provider_name,
						jwt_audience: input.jwt_audience,
						add_default_grants: input.add_default_grants,
						skip_auth_schema: input.skip_auth_schema,
						settings: input.settings,
					},
					{ signal },
				),
		}),
	"postgres.dataApi.update": (options) =>
		fromGenerated(options, {
			id: "postgres.dataApi.update",
			generated: "updateProjectBranchDataAPI",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.postgres.dataApi.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						databaseName: input.database_name,
						settings: {
							db_aggregates_enabled: input.db_aggregates_enabled,
							db_anon_role: input.db_anon_role,
							db_extra_search_path: input.db_extra_search_path,
							db_max_rows: input.db_max_rows,
							db_schemas: input.db_schemas,
							jwt_role_claim_key: input.jwt_role_claim_key,
							jwt_cache_max_lifetime:
								input.jwt_cache_max_lifetime,
							openapi_mode: input.openapi_mode,
							server_cors_allowed_origins:
								input.server_cors_allowed_origins,
							server_timing_enabled: input.server_timing_enabled,
						},
					},
					{ signal },
				),
		}),
	"postgres.dataApi.delete": (options) =>
		fromGenerated(options, {
			id: "postgres.dataApi.delete",
			generated: "deleteProjectBranchDataAPI",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.postgres.dataApi.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						databaseName: input.database_name,
					},
					{ signal },
				),
		}),
	"storage.get": (options) =>
		fromGenerated(options, {
			id: "storage.get",
			generated: "getProjectBranchStorage",
			output: output.BranchStorage,
			run: (neon, input, signal) =>
				neon.storage.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"storage.buckets.list": (options) =>
		fromGenerated(options, {
			id: "storage.buckets.list",
			generated: "listProjectBranchBuckets",
			output: output.BucketsListResponse.shape.buckets,
			run: (neon, input, signal) =>
				neon.storage.buckets.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"storage.buckets.create": (options) =>
		fromGenerated(options, {
			id: "storage.buckets.create",
			generated: "createProjectBranchBucket",
			output: output.Bucket,
			run: (neon, input, signal) =>
				neon.storage.buckets.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
						access_level: input.access_level,
					},
					{ signal },
				),
		}),
	"storage.buckets.delete": (options) =>
		fromGenerated(options, {
			id: "storage.buckets.delete",
			generated: "deleteProjectBranchBucket",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.storage.buckets.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						bucketName: input.bucket_name,
					},
					{ signal },
				),
		}),
	"storage.objects.list": (options) =>
		fromGenerated(options, {
			id: "storage.objects.list",
			generated: "listProjectBranchBucketObjects",
			output: z.looseObject({
				folders: z.array(z.string()),
				objects: z.array(
					z.looseObject({
						key: z.string(),
						size: z.number(),
						last_modified: z.string(),
						etag: z.string(),
					}),
				),
				prefix: z.string(),
			}),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectObjectList(
					neon,
					{
						project_id: input.project_id,
						branch_id: input.branch_id,
						bucket_name: input.bucket_name,
						prefix: input.prefix,
						delimiter: input.delimiter,
						limit: input.limit,
					},
					signal,
				),
		}),
	"storage.objects.delete": (options) =>
		fromGenerated(options, {
			id: "storage.objects.delete",
			generated: "deleteProjectBranchBucketObject",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.storage.objects.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						bucketName: input.bucket_name,
						objectKey: input.object_key,
					},
					{ signal },
				),
		}),
	"storage.objects.deleteByPrefix": (options) =>
		fromGenerated(options, {
			id: "storage.objects.deleteByPrefix",
			generated: "deleteProjectBranchBucketObjectsByPrefix",
			output: output.BucketObjectsDeletePrefixResponse,
			run: (neon, input, signal) =>
				neon.storage.objects.deleteByPrefix(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						bucketName: input.bucket_name,
						prefix: input.prefix,
					},
					{ signal },
				),
		}),
	"storage.objects.presign": (options) =>
		fromGenerated(options, {
			id: "storage.objects.presign",
			generated: "presignProjectBranchBucketObject",
			output: output.PresignResponse,
			secretOutputFields: [{ path: "$.url", kind: "setup" }],
			returnsOnlySecrets: true,
			run: (neon, input, signal) =>
				neon.storage.objects.presign(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						bucketName: input.bucket_name,
						objectKey: input.object_key,
						operation: input.operation,
						content_type: input.content_type,
						expires_in_seconds: input.expires_in_seconds,
					},
					{ signal },
				),
		}),
	"functions.list": (options) =>
		fromGenerated(options, {
			id: "functions.list",
			generated: "listProjectBranchFunctions",
			output: z.array(output.NeonFunction),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.functions.list(
						{
							projectId: input.project_id,
							branchId: input.branch_id,
							limit: input.limit,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"functions.get": (options) =>
		fromGenerated(options, {
			id: "functions.get",
			generated: "getProjectBranchFunction",
			output: output.NeonFunction,
			run: (neon, input, signal) =>
				neon.functions.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						slug: input.slug,
					},
					{ signal },
				),
		}),
	"functions.update": (options) =>
		fromGenerated(options, {
			id: "functions.update",
			generated: "updateProjectBranchFunction",
			output: output.NeonFunction,
			run: (neon, input, signal) =>
				neon.functions.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						slug: input.slug,
						name: input.name,
					},
					{ signal },
				),
		}),
	"functions.delete": (options) =>
		fromGenerated(options, {
			id: "functions.delete",
			generated: "deleteProjectBranchFunction",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.functions.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						slug: input.slug,
					},
					{ signal },
				),
		}),
	"functions.deploy": (options) =>
		fromGenerated(options, {
			id: "functions.deploy",
			generated: "createProjectBranchFunctionDeployment",
			// Functions config variables are gated behind a per-project flag (400 function_config_variables_unavailable).
			omit: ["config"],
			output: output.NeonFunctionDeployment.omit({ config: true }),
			run: (neon, input, signal) =>
				neon.functions.deploy(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						slug: input.slug,
						zip:
							input.zip === undefined
								? undefined
								: decodeBase64(input.zip),
						runtime: input.runtime,
						environment: input.environment,
					},
					{ signal },
				),
		}),
	"functions.customDomains.list": (options) =>
		fromGenerated(options, {
			id: "functions.customDomains.list",
			generated: "listProjectBranchCustomDomains",
			output: z.array(output.CustomDomain),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.functions.customDomains.list(
						{
							projectId: input.project_id,
							branchId: input.branch_id,
							limit: input.limit,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"functions.customDomains.register": (options) =>
		fromGenerated(options, {
			id: "functions.customDomains.register",
			generated: "registerProjectBranchCustomDomain",
			output: output.CustomDomain,
			run: (neon, input, signal) =>
				neon.functions.customDomains.register(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						domain: input.domain,
						entity_type: input.entity_type,
						entity_id: input.entity_id,
					},
					{ signal },
				),
		}),
	"functions.customDomains.delete": (options) =>
		fromGenerated(options, {
			id: "functions.customDomains.delete",
			generated: "deleteProjectBranchCustomDomain",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.functions.customDomains.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						domain: input.domain,
					},
					{ signal },
				),
		}),
	"triggers.list": (options) =>
		fromGenerated(options, {
			id: "triggers.list",
			generated: "listProjectBranchTriggers",
			output: output.TriggersListResponse.shape.triggers,
			run: (neon, input, signal) =>
				neon.triggers.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"triggers.get": (options) =>
		fromGenerated(options, {
			id: "triggers.get",
			generated: "getProjectBranchTrigger",
			output: output.Trigger,
			run: (neon, input, signal) =>
				neon.triggers.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						triggerId: input.trigger_id,
					},
					{ signal },
				),
		}),
	"triggers.create": (options) =>
		fromGenerated(options, {
			id: "triggers.create",
			generated: "createProjectBranchTrigger",
			output: output.Trigger,
			run: (neon, input, signal) =>
				neon.triggers.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						...input.body,
					},
					{ signal },
				),
		}),
	"triggers.update": (options) =>
		fromGenerated(options, {
			id: "triggers.update",
			generated: "updateProjectBranchTrigger",
			output: output.Trigger,
			run: (neon, input, signal) =>
				neon.triggers.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						triggerId: input.trigger_id,
						...input.body,
					},
					{ signal },
				),
		}),
	"triggers.delete": (options) =>
		fromGenerated(options, {
			id: "triggers.delete",
			generated: "deleteProjectBranchTrigger",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.triggers.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						triggerId: input.trigger_id,
					},
					{ signal },
				),
		}),
	"credentials.list": (options) =>
		fromGenerated(options, {
			id: "credentials.list",
			generated: "listCredentials",
			output: output.ListCredentialsResponse.shape.credentials,
			run: (neon, input, signal) =>
				neon.credentials.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"credentials.create": (options) =>
		fromGenerated(options, {
			id: "credentials.create",
			generated: "createCredential",
			output: output.CreateCredentialResponse,
			secretOutputFields: [
				{ path: "$.api_token", kind: "setup" },
				{ path: "$.s3_secret_access_key", kind: "setup" },
			],
			run: (neon, input, signal) =>
				neon.credentials.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
						scopes: input.scopes,
						principal_type: input.principal_type,
						expires_at: input.expires_at,
					},
					{ signal },
				),
		}),
	"credentials.revoke": (options) =>
		fromGenerated(options, {
			id: "credentials.revoke",
			generated: "revokeCredential",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.credentials.revoke(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						tokenId: input.token_id,
					},
					{ signal },
				),
		}),
	"credentials.rotate": (options) =>
		fromGenerated(options, {
			id: "credentials.rotate",
			generated: "rotateCredential",
			output: output.RotateCredentialResponse,
			secretOutputFields: [
				{ path: "$.api_token", kind: "setup" },
				{ path: "$.s3_secret_access_key", kind: "setup" },
			],
			returnsOnlySecrets: true,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
			run: (neon, input, signal) =>
				neon.credentials.rotate(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						tokenId: input.token_id,
					},
					{ signal },
				),
		}),
	"aiGateway.get": (options) =>
		fromGenerated(options, {
			id: "aiGateway.get",
			generated: "getProjectBranchAiGateway",
			output: output.BranchAiGateway,
			run: (neon, input, signal) =>
				neon.aiGateway.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"realtime.get": (options) =>
		fromGenerated(options, {
			id: "realtime.get",
			generated: "getProjectBranchRealtime",
			output: output.Realtime,
			run: (neon, input, signal) =>
				neon.realtime.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"realtime.enable": (options) =>
		fromGenerated(options, {
			id: "realtime.enable",
			generated: "enableProjectBranchRealtime",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.realtime.enable(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						allowed_origins: input.allowed_origins,
					},
					{ signal },
				),
		}),
	"realtime.disable": (options) =>
		fromGenerated(options, {
			id: "realtime.disable",
			generated: "disableProjectBranchRealtime",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.realtime.disable(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"realtime.secret": (options) =>
		fromGenerated(options, {
			id: "realtime.secret",
			generated: "getProjectBranchRealtimeSecret",
			output: output.RealtimeSecret,
			secretOutputFields: [{ path: "$.secret", kind: "setup" }],
			returnsOnlySecrets: true,
			requiresApproval: true,
			run: (neon, input, signal) =>
				neon.realtime.secret(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"realtime.rotateSecret": (options) =>
		fromGenerated(options, {
			id: "realtime.rotateSecret",
			generated: "rotateProjectBranchRealtimeSecret",
			output: z.null(),
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
			run: (neon, input, signal) =>
				neon.realtime.rotateSecret(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"logs.query": (options) =>
		fromGenerated(options, {
			id: "logs.query",
			generated: "queryProjectBranchLogs",
			output: z.array(output.ProjectBranchLogRecord),
			omit: ["cursor"],
			list: true,
			annotations: logReadAnnotations,
			requiresApproval: false,
			readOnlySafe: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.logs.query(
						{
							projectId: input.project_id,
							branchId: input.branch_id,
							since: input.since,
							start_time: input.start_time,
							end_time: input.end_time,
							limit: input.limit,
							sort_order: input.sort_order,
							source: input.source,
							service_name: input.service_name,
							scope_name: input.scope_name,
							minimum_severity: input.minimum_severity,
							severity_text: input.severity_text,
							body_contains: input.body_contains,
							trace_id: input.trace_id,
							logql: input.logql,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"logs.fields": (options) =>
		fromGenerated(options, {
			id: "logs.fields",
			generated: "listProjectBranchLogFields",
			output: output.ProjectBranchLogFieldsResponse.shape.fields,
			run: (neon, input, signal) =>
				neon.logs.fields(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"logs.fieldValues": (options) =>
		fromGenerated(options, {
			id: "logs.fieldValues",
			generated: "listProjectBranchLogFieldValues",
			output: output.ProjectBranchLogFieldValuesResponse,
			run: (neon, input, signal) =>
				neon.logs.fieldValues(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						fieldName: input.field_name,
						since: input.since,
						start_time: input.start_time,
						end_time: input.end_time,
						source: input.source,
						limit: input.limit,
					},
					{ signal },
				),
		}),
	"logs.loki.queryRange": lokiQueryRangeTool,
	"snapshots.list": (options) =>
		fromGenerated(options, {
			id: "snapshots.list",
			generated: "listSnapshots",
			output: z.array(output.Snapshot),
			run: (neon, input, signal) =>
				neon.snapshots.list(
					{ projectId: input.project_id },
					{ signal },
				),
		}),
	"snapshots.create": (options) =>
		fromGenerated(options, {
			id: "snapshots.create",
			generated: "createSnapshot",
			output: output.Snapshot,
			run: (neon, input, signal) =>
				neon.snapshots.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
						timestamp: input.timestamp,
						lsn: input.lsn,
						expiresAt: input.expires_at,
					},
					{ signal },
				),
		}),
	"snapshots.update": (options) =>
		fromGenerated(options, {
			id: "snapshots.update",
			generated: "updateSnapshot",
			output: output.Snapshot,
			run: (neon, input, signal) =>
				neon.snapshots.update(
					{
						projectId: input.project_id,
						snapshotId: input.snapshot_id,
						name: input.name,
						expiresAt: input.expires_at,
					},
					{ signal },
				),
		}),
	"snapshots.delete": (options) =>
		fromGenerated(options, {
			id: "snapshots.delete",
			generated: "deleteSnapshot",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.snapshots.delete(
					{
						projectId: input.project_id,
						snapshotId: input.snapshot_id,
					},
					{
						signal,
					},
				),
		}),
	"snapshots.restore": restoreSnapshotTool,
	"snapshots.getSchedule": (options) =>
		fromGenerated(options, {
			id: "snapshots.getSchedule",
			generated: "getSnapshotSchedule",
			output: output.BackupSchedule,
			run: (neon, input, signal) =>
				neon.snapshots.getSchedule(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"snapshots.setSchedule": setScheduleTool,
	"operations.list": (options) =>
		fromGenerated(options, {
			id: "operations.list",
			generated: "listProjectOperations",
			output: z.array(output.Operation),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.operations.list(
						{ projectId: input.project_id },
						{ signal },
					),
					input.limit,
				),
		}),
	"operations.get": (options) =>
		fromGenerated(options, {
			id: "operations.get",
			generated: "getProjectOperation",
			output: output.Operation,
			run: (neon, input, signal) =>
				neon.operations.get(
					{
						projectId: input.project_id,
						operationId: input.operation_id,
					},
					{
						signal,
					},
				),
		}),
	"auth.get": (options) =>
		fromGenerated(options, {
			id: "auth.get",
			generated: "getNeonAuth",
			output: output.NeonAuthIntegration,
			run: (neon, input, signal) =>
				neon.auth.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"auth.create": (options) =>
		fromGenerated(options, {
			id: "auth.create",
			generated: "createNeonAuth",
			output: output.NeonAuthCreateIntegrationResponse,
			secretOutputFields: [
				{ path: "$.secret_server_key", kind: "setup" },
			],
			run: (neon, input, signal) =>
				neon.auth.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						auth_provider: input.auth_provider,
						database_name: input.database_name,
					},
					{ signal },
				),
		}),
	"auth.disable": (options) =>
		fromGenerated(options, {
			id: "auth.disable",
			generated: "disableNeonAuth",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.auth.disable(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						deleteData: input.delete_data,
					},
					{ signal },
				),
		}),
	"auth.updateConfig": (options) =>
		fromGenerated(options, {
			id: "auth.updateConfig",
			generated: "updateNeonAuthConfig",
			output: output.NeonAuthConfigResponse,
			run: (neon, input, signal) =>
				neon.auth.updateConfig(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
					},
					{ signal },
				),
		}),
	"auth.oauthProviders.list": (options) =>
		fromGenerated(options, {
			id: "auth.oauthProviders.list",
			generated: "listBranchNeonAuthOauthProviders",
			output: output.ListNeonAuthOauthProvidersResponse.shape.providers,
			secretOutputFields: [
				{ path: "$[*].client_secret", kind: "stored" },
			],
			run: (neon, input, signal) =>
				neon.auth.oauthProviders.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"auth.oauthProviders.add": (options) =>
		fromGenerated(options, {
			id: "auth.oauthProviders.add",
			generated: "addBranchNeonAuthOauthProvider",
			output: output.NeonAuthOauthProvider,
			secretOutputFields: [{ path: "$.client_secret", kind: "stored" }],
			run: (neon, input, signal) =>
				neon.auth.oauthProviders.add(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						id: input.id,
						client_id: input.client_id,
						client_secret: input.client_secret,
						microsoft_tenant_id: input.microsoft_tenant_id,
						apple_team_id: input.apple_team_id,
						apple_key_id: input.apple_key_id,
					},
					{ signal },
				),
		}),
	"auth.oauthProviders.update": (options) =>
		fromGenerated(options, {
			id: "auth.oauthProviders.update",
			generated: "updateBranchNeonAuthOauthProvider",
			output: output.NeonAuthOauthProvider,
			secretOutputFields: [{ path: "$.client_secret", kind: "stored" }],
			run: (neon, input, signal) =>
				neon.auth.oauthProviders.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						providerId: input.oauth_provider_id,
						client_id: input.client_id,
						client_secret: input.client_secret,
						microsoft_tenant_id: input.microsoft_tenant_id,
						apple_team_id: input.apple_team_id,
						apple_key_id: input.apple_key_id,
					},
					{ signal },
				),
		}),
	"auth.oauthProviders.delete": (options) =>
		fromGenerated(options, {
			id: "auth.oauthProviders.delete",
			generated: "deleteBranchNeonAuthOauthProvider",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.auth.oauthProviders.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						providerId: input.oauth_provider_id,
					},
					{ signal },
				),
		}),
	"auth.oauthServer.get": (options) =>
		fromGenerated(options, {
			id: "auth.oauthServer.get",
			generated: "getNeonAuthOAuthProviderPlugin",
			output: output.NeonAuthOAuthProviderConfig,
			run: (neon, input, signal) =>
				neon.auth.oauthServer.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
					},
					{ signal },
				),
		}),
	"auth.oauthServer.update": (options) =>
		fromGenerated(options, {
			id: "auth.oauthServer.update",
			generated: "updateNeonAuthOAuthProviderPlugin",
			output: output.NeonAuthOAuthProviderConfig,
			run: (neon, input, signal) =>
				neon.auth.oauthServer.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
						login_page: input.login_page,
						consent_page: input.consent_page,
						mcp: input.mcp,
						resources: input.resources,
					},
					{ signal },
				),
		}),
	"auth.oauthClients.list": (options) =>
		fromGenerated(options, {
			id: "auth.oauthClients.list",
			generated: "listNeonAuthOAuthClients",
			output: output.ListNeonAuthOAuthClientsResponse.shape.clients,
			run: (neon, input, signal) =>
				neon.auth.oauthClients.list(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
					},
					{ signal },
				),
		}),
	"auth.oauthClients.get": (options) =>
		fromGenerated(options, {
			id: "auth.oauthClients.get",
			generated: "getNeonAuthOAuthClient",
			output: output.NeonAuthOAuthClient,
			run: (neon, input, signal) =>
				neon.auth.oauthClients.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						clientId: input.client_id,
					},
					{ signal },
				),
		}),
	"auth.oauthClients.create": (options) =>
		fromGenerated(options, {
			id: "auth.oauthClients.create",
			generated: "createNeonAuthOAuthClient",
			output: output.NeonAuthOAuthClientCreated,
			secretOutputFields: [{ path: "$.client_secret", kind: "setup" }],
			run: (neon, input, signal) =>
				neon.auth.oauthClients.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						name: input.name,
						redirect_uris: input.redirect_uris,
						type: input.type,
						resources: input.resources,
						skip_consent: input.skip_consent,
					},
					{ signal },
				),
		}),
	"auth.oauthClients.update": (options) =>
		fromGenerated(options, {
			id: "auth.oauthClients.update",
			generated: "updateNeonAuthOAuthClient",
			output: output.NeonAuthOAuthClient,
			run: (neon, input, signal) =>
				neon.auth.oauthClients.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						clientId: input.client_id,
						name: input.name,
						redirect_uris: input.redirect_uris,
						skip_consent: input.skip_consent,
						disabled: input.disabled,
						resources: input.resources,
					},
					{ signal },
				),
		}),
	"auth.oauthClients.delete": (options) =>
		fromGenerated(options, {
			id: "auth.oauthClients.delete",
			generated: "deleteNeonAuthOAuthClient",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.auth.oauthClients.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						clientId: input.client_id,
					},
					{ signal },
				),
		}),
	"auth.oauthClients.rotateSecret": (options) =>
		fromGenerated(options, {
			id: "auth.oauthClients.rotateSecret",
			generated: "rotateNeonAuthOAuthClientSecret",
			output: output.NeonAuthOAuthClientSecret,
			secretOutputFields: [{ path: "$.client_secret", kind: "setup" }],
			returnsOnlySecrets: true,
			run: (neon, input, signal) =>
				neon.auth.oauthClients.rotateSecret(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						clientId: input.client_id,
					},
					{ signal },
				),
		}),
	"auth.trustedDomains.list": (options) =>
		fromGenerated(options, {
			id: "auth.trustedDomains.list",
			generated: "listBranchNeonAuthTrustedDomains",
			output: z.array(output.NeonAuthRedirectURIWhitelistDomain),
			run: (neon, input, signal) =>
				neon.auth.trustedDomains.list(
					{ projectId: input.project_id, branchId: input.branch_id },
					{
						signal,
					},
				),
		}),
	"auth.trustedDomains.add": (options) =>
		fromGenerated(options, {
			id: "auth.trustedDomains.add",
			generated: "addBranchNeonAuthTrustedDomain",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.auth.trustedDomains.add(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						domain: input.domain,
						auth_provider: input.auth_provider,
					},
					{ signal },
				),
		}),
	"auth.trustedDomains.delete": (options) =>
		fromGenerated(options, {
			id: "auth.trustedDomains.delete",
			generated: "deleteBranchNeonAuthTrustedDomain",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.auth.trustedDomains.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						auth_provider: input.auth_provider,
						domains: input.domains,
					},
					{ signal },
				),
		}),
	"auth.users.create": (options) =>
		fromGenerated(options, {
			id: "auth.users.create",
			generated: "createBranchNeonAuthNewUser",
			output: output.NeonAuthCreateNewUserResponse,
			run: (neon, input, signal) =>
				neon.auth.users.create(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						email: input.email,
						name: input.name,
					},
					{ signal },
				),
		}),
	"auth.users.delete": (options) =>
		fromGenerated(options, {
			id: "auth.users.delete",
			generated: "deleteBranchNeonAuthUser",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.auth.users.delete(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						authUserId: input.auth_user_id,
					},
					{ signal },
				),
		}),
	"auth.users.updateRole": (options) =>
		fromGenerated(options, {
			id: "auth.users.updateRole",
			generated: "updateNeonAuthUserRole",
			output: output.UpdateNeonAuthUserRoleResponse,
			run: (neon, input, signal) =>
				neon.auth.users.updateRole(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						authUserId: input.auth_user_id,
						roles: input.roles,
					},
					{ signal },
				),
		}),
	"auth.allowLocalhost.get": (options) =>
		fromGenerated(options, {
			id: "auth.allowLocalhost.get",
			generated: "getNeonAuthAllowLocalhost",
			output: output.NeonAuthAllowLocalhostResponse,
			run: (neon, input, signal) =>
				neon.auth.allowLocalhost.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"auth.allowLocalhost.update": (options) =>
		fromGenerated(options, {
			id: "auth.allowLocalhost.update",
			generated: "updateNeonAuthAllowLocalhost",
			output: output.NeonAuthAllowLocalhostResponse,
			run: (neon, input, signal) =>
				neon.auth.allowLocalhost.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						allow_localhost: input.allow_localhost,
					},
					{ signal },
				),
		}),
	"auth.emailAndPassword.get": (options) =>
		fromGenerated(options, {
			id: "auth.emailAndPassword.get",
			generated: "getNeonAuthEmailAndPasswordConfig",
			output: output.NeonAuthEmailAndPasswordConfig,
			run: (neon, input, signal) =>
				neon.auth.emailAndPassword.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"auth.emailAndPassword.update": (options) =>
		fromGenerated(options, {
			id: "auth.emailAndPassword.update",
			generated: "updateNeonAuthEmailAndPasswordConfig",
			output: output.NeonAuthEmailAndPasswordConfig,
			run: (neon, input, signal) =>
				neon.auth.emailAndPassword.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
						email_verification_method:
							input.email_verification_method,
						require_email_verification:
							input.require_email_verification,
						auto_sign_in_after_verification:
							input.auto_sign_in_after_verification,
						send_verification_email_on_sign_up:
							input.send_verification_email_on_sign_up,
						send_verification_email_on_sign_in:
							input.send_verification_email_on_sign_in,
						disable_sign_up: input.disable_sign_up,
						revoke_sessions_on_password_reset:
							input.revoke_sessions_on_password_reset,
					},
					{ signal },
				),
		}),
	"auth.emailProvider.get": (options) =>
		fromGenerated(options, {
			id: "auth.emailProvider.get",
			generated: "getNeonAuthEmailProvider",
			output: output.NeonAuthEmailServerConfigResponse,
			secretOutputFields: [{ path: "$.password", kind: "stored" }],
			readOnlySafe: true,
			run: (neon, input, signal) =>
				neon.auth.emailProvider.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
					},
					{ signal },
				),
		}),
	"auth.emailProvider.update": (options) =>
		fromGenerated(options, {
			id: "auth.emailProvider.update",
			generated: "updateNeonAuthEmailProvider",
			output: output.NeonAuthEmailServerConfigResponse,
			secretOutputFields: [{ path: "$.password", kind: "stored" }],
			run: (neon, input, signal) =>
				neon.auth.emailProvider.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						...input.body,
					},
					{ signal },
				),
		}),
	"auth.emailProvider.sendTest": (options) =>
		fromGenerated(options, {
			id: "auth.emailProvider.sendTest",
			generated: "sendNeonAuthEmailProviderTest",
			output: output.SendNeonAuthTestEmailResponse,
			run: (neon, input, signal) =>
				neon.auth.emailProvider.sendTest(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						recipient_email: input.recipient_email,
					},
					{ signal },
				),
		}),
	"auth.plugins.get": (options) =>
		fromGenerated(options, {
			id: "auth.plugins.get",
			generated: "getNeonAuthPluginConfigs",
			output: output.NeonAuthPluginConfigs,
			secretOutputFields: [
				{ path: "$.email_provider.password", kind: "stored" },
				{ path: "$.oauth_providers[*].client_secret", kind: "stored" },
			],
			readOnlySafe: true,
			run: (neon, input, signal) =>
				neon.auth.plugins.get(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
					},
					{ signal },
				),
		}),
	"auth.plugins.magicLink.update": (options) =>
		fromGenerated(options, {
			id: "auth.plugins.magicLink.update",
			generated: "updateNeonAuthMagicLinkPlugin",
			output: output.NeonAuthMagicLinkConfig,
			run: (neon, input, signal) =>
				neon.auth.plugins.magicLink.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
						expires_in: input.expires_in,
						disable_sign_up: input.disable_sign_up,
					},
					{ signal },
				),
		}),
	"auth.plugins.organization.update": (options) =>
		fromGenerated(options, {
			id: "auth.plugins.organization.update",
			generated: "updateNeonAuthOrganizationPlugin",
			output: output.NeonAuthOrganizationConfig,
			run: (neon, input, signal) =>
				neon.auth.plugins.organization.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
						organization_limit: input.organization_limit,
						membership_limit: input.membership_limit,
						creator_role: input.creator_role,
						send_invitation_email: input.send_invitation_email,
					},
					{ signal },
				),
		}),
	"auth.plugins.phoneNumber.get": (options) =>
		fromGenerated(options, {
			id: "auth.plugins.phoneNumber.get",
			generated: "getNeonAuthPhoneNumberPlugin",
			output: output.NeonAuthPhoneNumberConfig,
			run: (neon, input, signal) =>
				neon.auth.plugins.phoneNumber.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"auth.plugins.phoneNumber.update": (options) =>
		fromGenerated(options, {
			id: "auth.plugins.phoneNumber.update",
			generated: "updateNeonAuthPhoneNumberPlugin",
			output: output.NeonAuthPhoneNumberConfig,
			run: (neon, input, signal) =>
				neon.auth.plugins.phoneNumber.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
						otp_expires_in: input.otp_expires_in,
					},
					{ signal },
				),
		}),
	"auth.webhooks.get": (options) =>
		fromGenerated(options, {
			id: "auth.webhooks.get",
			generated: "getNeonAuthWebhookConfig",
			output: output.NeonAuthWebhookConfig,
			run: (neon, input, signal) =>
				neon.auth.webhooks.get(
					{ projectId: input.project_id, branchId: input.branch_id },
					{ signal },
				),
		}),
	"auth.webhooks.update": (options) =>
		fromGenerated(options, {
			id: "auth.webhooks.update",
			generated: "updateNeonAuthWebhookConfig",
			output: output.NeonAuthWebhookConfig,
			run: (neon, input, signal) =>
				neon.auth.webhooks.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
						webhook_url: input.webhook_url,
						enabled_events: input.enabled_events,
						timeout_seconds: input.timeout_seconds,
					},
					{ signal },
				),
		}),
	"auth.logsExport.update": (options) =>
		fromGenerated(options, {
			id: "auth.logsExport.update",
			generated: "updateNeonAuthLogsExport",
			output: output.NeonAuthLogsExportConfig,
			run: (neon, input, signal) =>
				neon.auth.logsExport.update(
					{
						projectId: input.project_id,
						branchId: input.branch_id,
						enabled: input.enabled,
					},
					{ signal },
				),
		}),
	"consumption.perProject": (options) =>
		fromGenerated(options, {
			id: "consumption.perProject",
			generated: "getConsumptionHistoryPerProject",
			output: z.array(output.ConsumptionHistoryPerProject),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.consumption.perProject(
						{
							limit: input.limit,
							project_ids: input.project_ids,
							from: input.from,
							to: input.to,
							granularity: input.granularity,
							org_id: input.org_id,
							include_v1_metrics: input.include_v1_metrics,
							metrics: input.metrics,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"consumption.perProjectV2": (options) =>
		fromGenerated(options, {
			id: "consumption.perProjectV2",
			generated: "getConsumptionHistoryPerProjectV2",
			output: z.array(output.ConsumptionHistoryPerProjectV2),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.consumption.perProjectV2(
						{
							limit: input.limit,
							project_ids: input.project_ids,
							from: input.from,
							to: input.to,
							granularity: input.granularity,
							org_id: input.org_id,
							metrics: input.metrics,
							group_by: input.group_by,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"consumption.perBranchV2": (options) =>
		fromGenerated(options, {
			id: "consumption.perBranchV2",
			generated: "getConsumptionHistoryPerBranchV2",
			output: z.array(output.ConsumptionHistoryPerBranchV2),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.consumption.perBranchV2(
						{
							limit: input.limit,
							project_ids: input.project_ids,
							branch_ids: input.branch_ids,
							from: input.from,
							to: input.to,
							granularity: input.granularity,
							org_id: input.org_id,
							metrics: input.metrics,
							group_by: input.group_by,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"apiKeys.list": (options) =>
		fromGenerated(options, {
			id: "apiKeys.list",
			generated: "listApiKeys",
			output: z.array(output.ApiKeysListResponseItem),
			run: (neon, _input, signal) => neon.apiKeys.list({ signal }),
		}),
	"apiKeys.create": (options) =>
		fromGenerated(options, {
			id: "apiKeys.create",
			generated: "createApiKey",
			output: output.ApiKeyCreateResponse,
			secretOutputFields: [{ path: "$.key", kind: "setup" }],
			run: (neon, input, signal) =>
				neon.apiKeys.create({ keyName: input.key_name }, { signal }),
		}),
	"apiKeys.revoke": (options) =>
		fromGenerated(options, {
			id: "apiKeys.revoke",
			generated: "revokeApiKey",
			output: output.ApiKeyRevokeResponse,
			run: (neon, input, signal) =>
				neon.apiKeys.revoke({ keyId: input.key_id }, { signal }),
		}),
	"organizations.get": (options) =>
		fromGenerated(options, {
			id: "organizations.get",
			generated: "getOrganization",
			output: output.Organization,
			run: (neon, input, signal) =>
				neon.organizations.get({ orgId: input.org_id }, { signal }),
		}),
	"organizations.members.list": (options) =>
		fromGenerated(options, {
			id: "organizations.members.list",
			generated: "getOrganizationMembers",
			output: z.array(output.MemberWithUser),
			omit: ["cursor"],
			list: true,
			run: (neon, input, signal) =>
				collectPages(
					neon.organizations.members.list(
						{
							orgId: input.org_id,
							sort_by: input.sort_by,
							sort_order: input.sort_order,
							limit: input.limit,
						},
						{ signal },
					),
					input.limit,
				),
		}),
	"organizations.members.get": (options) =>
		fromGenerated(options, {
			id: "organizations.members.get",
			generated: "getOrganizationMember",
			output: output.Member,
			run: (neon, input, signal) =>
				neon.organizations.members.get(
					{ orgId: input.org_id, memberId: input.member_id },
					{ signal },
				),
		}),
	"organizations.members.update": (options) =>
		fromGenerated(options, {
			id: "organizations.members.update",
			generated: "updateOrganizationMember",
			output: output.Member,
			run: (neon, input, signal) =>
				neon.organizations.members.update(
					{
						orgId: input.org_id,
						memberId: input.member_id,
						role: input.role,
					},
					{ signal },
				),
		}),
	"organizations.members.remove": (options) =>
		fromGenerated(options, {
			id: "organizations.members.remove",
			generated: "removeOrganizationMember",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.organizations.members.remove(
					{ orgId: input.org_id, memberId: input.member_id },
					{ signal },
				),
		}),
	"organizations.invitations.list": (options) =>
		fromGenerated(options, {
			id: "organizations.invitations.list",
			generated: "getOrganizationInvitations",
			output: output.OrganizationInvitationsResponse.shape.invitations,
			run: (neon, input, signal) =>
				neon.organizations.invitations.list(
					{ orgId: input.org_id },
					{ signal },
				),
		}),
	"organizations.invitations.create": (options) =>
		fromGenerated(options, {
			id: "organizations.invitations.create",
			generated: "createOrganizationInvitations",
			output: output.OrganizationInvitationsResponse.shape.invitations,
			run: (neon, input, signal) =>
				neon.organizations.invitations.create(
					{ orgId: input.org_id, invitations: input.invitations },
					{ signal },
				),
		}),
	"organizations.spendingLimit.get": (options) =>
		fromGenerated(options, {
			id: "organizations.spendingLimit.get",
			generated: "getOrganizationSpendingLimit",
			output: output.SpendingLimitResponse,
			run: (neon, input, signal) =>
				neon.organizations.spendingLimit.get(
					{ orgId: input.org_id },
					{ signal },
				),
		}),
	"organizations.spendingLimit.set": (options) =>
		fromGenerated(options, {
			id: "organizations.spendingLimit.set",
			generated: "setOrganizationSpendingLimit",
			output: output.SpendingLimitResponse,
			run: (neon, input, signal) =>
				neon.organizations.spendingLimit.set(
					{
						orgId: input.org_id,
						spendingLimitCents: input.spending_limit_cents,
						spendingLimitEnabled: input.spending_limit_enabled,
					},
					{ signal },
				),
		}),
	"organizations.spendingLimit.disable": (options) =>
		fromGenerated(options, {
			id: "organizations.spendingLimit.disable",
			generated: "disableOrganizationSpendingLimit",
			output: output.SpendingLimitResponse,
			run: (neon, input, signal) =>
				neon.organizations.spendingLimit.disable(
					{ orgId: input.org_id },
					{ signal },
				),
		}),
	"organizations.spendingLimit.delete": (options) =>
		fromGenerated(options, {
			id: "organizations.spendingLimit.delete",
			generated: "deleteOrganizationSpendingLimit",
			output: z.null(),
			run: (neon, input, signal) =>
				neon.organizations.spendingLimit.delete(
					{ orgId: input.org_id },
					{ signal },
				),
		}),
	"organizations.apiKeys.list": (options) =>
		fromGenerated(options, {
			id: "organizations.apiKeys.list",
			generated: "listOrgApiKeys",
			output: z.array(output.OrgApiKeysListResponseItem),
			run: (neon, input, signal) =>
				neon.organizations.apiKeys.list(
					{ orgId: input.org_id },
					{ signal },
				),
		}),
	"organizations.apiKeys.create": (options) =>
		fromGenerated(options, {
			id: "organizations.apiKeys.create",
			generated: "createOrgApiKey",
			output: output.OrgApiKeyCreateResponse,
			secretOutputFields: [{ path: "$.key", kind: "setup" }],
			run: (neon, input, signal) =>
				neon.organizations.apiKeys.create(
					{
						orgId: input.org_id,
						keyName: input.key_name,
						projectId: input.project_id,
					},
					{ signal },
				),
		}),
	"organizations.apiKeys.revoke": (options) =>
		fromGenerated(options, {
			id: "organizations.apiKeys.revoke",
			generated: "revokeOrgApiKey",
			output: output.OrgApiKeyRevokeResponse,
			run: (neon, input, signal) =>
				neon.organizations.apiKeys.revoke(
					{ orgId: input.org_id, keyId: input.key_id },
					{ signal },
				),
		}),
	"regions.list": (options) =>
		bindTool(
			options,
			{
				operationId: "regions.list",
				id: publishedId("regions.list"),
				title: "List regions",
				description:
					"Lists the regions you can create projects in. An organization API key gets 404.",
				inputSchema: z.strictObject({}),
				outputSchema: z.array(output.RegionResponse),
				annotations: { readOnlyHint: true, openWorldHint: false },
				requiresApproval: false,
				metadata: {
					method: "GET",
					readOnlySafe: true,
					path: "/regions",
					stability: "stable",
					deprecated: false,
					tags: ["Region"],
				},
			},
			(neon, _input, signal) => neon.regions.list({ signal }),
		),
	"user.me": (options) =>
		fromGenerated(options, {
			id: "user.me",
			generated: "getCurrentUserInfo",
			output: output.CurrentUserInfoResponse,
			run: (neon, _input, signal) => neon.user.me({ signal }),
		}),
	"incidents.list": listIncidentsTool,
	"user.organizations": userOrganizationsTool,
	"auth.getConfig": getAuthConfigTool,
	"resources.search": searchResourcesTool,
	"sql.run": runSqlTool,
	"sql.runTransaction": runSqlTransactionTool,
	"sql.explain": explainSqlTool,
	"schema.listTables": listTablesTool,
	"schema.describeTable": describeTableTool,
	"branches.describe": describeBranchTool,
	"queries.listSlow": listSlowQueriesTool,
	"database.inspect": inspectDatabaseTool,
	"migrations.prepare": prepareMigrationTool,
	"migrations.complete": completeMigrationTool,
	"queryTuning.prepare": prepareQueryTuningTool,
	"queryTuning.complete": completeQueryTuningTool,
	"resources.fetch": fetchResourceTool,
	"docs.search": searchDocsTool,
	"docs.get": getDocTool,
	"api.search": searchApiTool,
	"api.call": callApiTool,
	"feedback.send": sendFeedbackTool,
} satisfies Record<NeonToolId, (options: ToolClientOptions) => unknown>;
