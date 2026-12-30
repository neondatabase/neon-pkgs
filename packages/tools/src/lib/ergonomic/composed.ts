import * as z from "zod";
import {
	pathInputDescriptions,
	toolDescriptions,
} from "../../descriptions.gen.js";
import * as output from "../../generated/output.gen.js";
import * as zod from "../../generated/zod.gen.js";
import {
	COMPUTE_ID_DESCRIPTION,
	databaseNameField,
	resolveConnection,
	roleNameField,
} from "../custom/sql/connection.js";
import { bindTool, publishedId, type ToolClientOptions } from "./bind.js";

const writeAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	openWorldHint: false,
} as const;

const readAnnotations = {
	readOnlyHint: true,
	openWorldHint: false,
} as const;

const pooledField = z
	.boolean()
	.describe("Pooled connection string; default true, false for a direct one.")
	.optional();

const branchCreateFields = zod.zBranchCreateRequest.shape.branch.unwrap().shape;

const parentIdField = branchCreateFields.parent_id.describe(
	"Parent br-... id. Omit for the default branch.",
);
const projectCreateFields = zod.zCreateProjectBody.shape.project.shape;

const computeSettingsSchema = z
	.strictObject({
		min_cu: zod.zComputeUnit.optional(),
		max_cu: zod.zComputeUnit.optional(),
		suspend_timeout_seconds: zod.zSuspendTimeoutSeconds.optional(),
	})
	.describe("Autoscaling limits and suspend timeout.")
	.optional();

const mapCompute = (
	compute:
		| {
				min_cu?: number;
				max_cu?: number;
				suspend_timeout_seconds?: number;
		  }
		| undefined,
) =>
	compute === undefined
		? undefined
		: {
				minCu: compute.min_cu,
				maxCu: compute.max_cu,
				suspendTimeoutSeconds: compute.suspend_timeout_seconds,
			};

const NO_COMPUTE_WITH_COMPUTE =
	"Pass compute settings or no_compute, not both.";

export const createBranchInputSchema = z
	.strictObject({
		project_id: zod.zCreateProjectBranchPath.shape.project_id.describe(
			pathInputDescriptions.project_id,
		),
		name: branchCreateFields.name,
		parent_id: parentIdField,
		parent_lsn: branchCreateFields.parent_lsn
			.unwrap()
			.regex(/^[\da-fA-F]{1,8}\/[\da-fA-F]{1,8}$/)
			.optional()
			.describe("Parent WAL position, e.g. 0/19FEBF0."),
		parent_timestamp: z.iso
			.datetime({ offset: true })
			// JSON Schema's date-time already covers offsets. Omit Zod's duplicate regex from tools/list.
			.meta({ pattern: undefined })
			.optional()
			.describe(
				"RFC 3339 time on the parent, e.g. 2026-01-02T03:04:05Z.",
			),
		schema_only: z
			.boolean()
			.describe(
				"Copy the schema without rows into a root branch, which has no parent to reset from.",
			)
			.optional(),
		compute: computeSettingsSchema,
		no_compute: z
			.boolean()
			.describe(
				"Skip the read-write endpoint. Cannot be combined with compute or schema_only.",
			)
			.optional(),
	})
	.superRefine((value, ctx) => {
		if (
			value.parent_lsn !== undefined &&
			value.parent_timestamp !== undefined
		) {
			ctx.addIssue({
				code: "custom",
				message: "Pass parent_lsn or parent_timestamp, not both.",
				path: ["parent_timestamp"],
			});
		}
		if (value.no_compute === true && value.compute !== undefined) {
			ctx.addIssue({
				code: "custom",
				message: NO_COMPUTE_WITH_COMPUTE,
				path: ["no_compute"],
			});
		}
		if (value.schema_only === true && value.no_compute === true) {
			ctx.addIssue({
				code: "custom",
				message:
					"schema_only needs a read-write compute; omit no_compute.",
				path: ["no_compute"],
			});
		}
	});

export const createBranchAndConnectInputSchema = z.strictObject({
	project_id: zod.zCreateProjectBranchPath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	name: branchCreateFields.name,
	parent_id: parentIdField,
	compute: computeSettingsSchema,
	pooled: pooledField,
});

export const createProjectInputSchema = z.strictObject({
	...projectCreateFields,
});

export const createProjectAndConnectInputSchema = z.strictObject({
	...projectCreateFields,
	pooled: pooledField,
});

export const getDefaultInputSchema = z.strictObject({
	project_id: zod.zListProjectBranchesPath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
});

export const resetFromParentInputSchema = z.strictObject({
	project_id: zod.zRestoreProjectBranchPath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	branch_id: zod.zRestoreProjectBranchPath.shape.branch_id.describe(
		pathInputDescriptions.branch_id,
	),
	preserve_under_name:
		zod.zBranchRestoreRequest.shape.preserve_under_name.describe(
			"Name under which to save the current branch before the reset. Required when the branch has children; those children move to the new branch.",
		),
});

const compareQuery = zod.zGetProjectBranchSchemaComparisonQuery.shape;

export const compareSchemaInputSchema = z.strictObject({
	project_id:
		zod.zGetProjectBranchSchemaComparisonPath.shape.project_id.describe(
			pathInputDescriptions.project_id,
		),
	branch_id:
		zod.zGetProjectBranchSchemaComparisonPath.shape.branch_id.describe(
			pathInputDescriptions.branch_id,
		),
	database_name: compareQuery.db_name,
	base_branch_id: compareQuery.base_branch_id.describe(
		"Branch id (br-...) to compare against, not its name. Omit for the parent branch.",
	),
	lsn: compareQuery.lsn,
	timestamp: compareQuery.timestamp,
	base_lsn: compareQuery.base_lsn,
	base_timestamp: compareQuery.base_timestamp,
});

export const lokiQueryRangeInputSchema = z.strictObject({
	project_id: zod.zQueryProjectBranchLogsPath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	branch_id: zod.zQueryProjectBranchLogsPath.shape.branch_id.describe(
		pathInputDescriptions.branch_id,
	),
	query: z
		.string()
		.min(1)
		.describe(
			"One selector with line or string-metadata filters, or sum by (...) (count_over_time(...[range])). Source label: entity_type. No parsers or other metrics.",
		),
	since: z
		.string()
		.describe(
			"Lookback as a Go duration such as 30m or 24h, ending at end or now. Defaults to 1h. start takes precedence.",
		)
		.optional(),
	start: z
		.string()
		.describe("Window start as RFC 3339 or Unix nanoseconds.")
		.optional(),
	end: z
		.string()
		.describe(
			"Window end as RFC 3339 or Unix nanoseconds. Defaults to now.",
		)
		.optional(),
	step: z
		.union([z.string(), z.number()])
		.describe(
			"Seconds (60) or duration (1m) between points; match [range] to sum.",
		)
		.optional(),
	limit: z
		.number()
		.int()
		.positive()
		.describe("Max log lines for log queries; server cap applies.")
		.optional(),
	direction: z
		.enum(["forward", "backward"])
		.describe("backward (default) is newest first.")
		.optional(),
});

const lokiQueryRangeOutputSchema = z.looseObject({
	status: z.string().describe("Expected: success."),
	data: z
		.discriminatedUnion("resultType", [
			z.looseObject({
				resultType: z.literal("streams"),
				result: z.array(
					z.looseObject({
						stream: z.record(z.string(), z.string()),
						values: z.array(z.tuple([z.string(), z.string()])),
					}),
				),
			}),
			z.looseObject({
				resultType: z.literal("matrix"),
				result: z.array(
					z.looseObject({
						metric: z.record(z.string(), z.string()),
						values: z.array(z.tuple([z.number(), z.string()])),
					}),
				),
			}),
		])
		.describe(
			"Streams [ns, line] or matrix [seconds, count]. Overlaps don't sum.",
		),
	warnings: z.array(z.string()).nullish().describe("Includes row caps."),
});

export const lokiQueryRangeTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "logs.loki.queryRange",
			id: publishedId("logs.loki.queryRange"),
			title: "Query branch logs (Loki)",
			description:
				"Returns Loki streams or histogram matrices. Capped logs may be incomplete; no cursor. Use {{logs.query}} for records or {{logs.fields}}/{{logs.fieldValues}} for labels.",
			inputSchema: lokiQueryRangeInputSchema,
			outputSchema: lokiQueryRangeOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			requiresApproval: false,
			metadata: {
				method: "GET",
				readOnlySafe: true,
				path: "/telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/query_range",
				stability: "beta",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) =>
			neon.logs.loki.queryRange(
				{
					projectId: input.project_id,
					branchId: input.branch_id,
					query: input.query,
					since: input.since,
					start: input.start,
					end: input.end,
					step: input.step,
					limit: input.limit,
					direction: input.direction,
				},
				{ signal },
			),
	);

export const connectionStringInputSchema = z.strictObject({
	project_id: zod.zGetConnectionUriPath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	branch_id: zod.zGetConnectionUriQuery.shape.branch_id.describe(
		`${pathInputDescriptions.branch_id} Omit it for the default branch.`,
	),
	endpoint_id: zod.zGetConnectionUriQuery.shape.endpoint_id.describe(
		COMPUTE_ID_DESCRIPTION,
	),
	database_name: databaseNameField,
	role_name: roleNameField,
	pooled: pooledField,
});

const roleCreateFields = zod.zCreateProjectBranchRoleBody.shape.role.shape;

const ACCESS_FIELDS_NEED_SCOPED_ACCESS =
	"database_name and schemas apply only to access read_only or read_write.";

export const createRoleInputSchema = z
	.strictObject({
		project_id: zod.zCreateProjectBranchRolePath.shape.project_id.describe(
			pathInputDescriptions.project_id,
		),
		branch_id: zod.zCreateProjectBranchRolePath.shape.branch_id.describe(
			pathInputDescriptions.branch_id,
		),
		name: roleCreateFields.name,
		no_login: roleCreateFields.no_login,
		access: z
			.enum(["admin", "read_only", "read_write"])
			.describe(
				"read_only grants SELECT; read_write adds INSERT, UPDATE, DELETE, and sequences, on top of what PUBLIC has. Default admin joins neon_superuser.",
			)
			.optional(),
		database_name: z
			.string()
			.min(1)
			.describe(
				"Database a read_only or read_write role is scoped to. Optional when the branch has exactly one database.",
			)
			.optional(),
		schemas: z
			.array(z.string().min(1))
			.min(1)
			.describe(
				'Schemas a read_only or read_write role can use. Default ["public"].',
			)
			.optional(),
	})
	.superRefine((value, ctx) => {
		const scoped =
			value.access === "read_only" || value.access === "read_write";
		if (
			!scoped &&
			(value.database_name !== undefined || value.schemas !== undefined)
		) {
			ctx.addIssue({
				code: "custom",
				message: ACCESS_FIELDS_NEED_SCOPED_ACCESS,
				path: [
					value.database_name === undefined
						? "schemas"
						: "database_name",
				],
			});
		}
	});

export const restoreSnapshotInputSchema = z.strictObject({
	project_id: zod.zRestoreSnapshotPath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	snapshot_id: zod.zRestoreSnapshotPath.shape.snapshot_id,
	name: zod.zRestoreSnapshotBody.shape.name,
	target_branch_id: zod.zRestoreSnapshotBody.shape.target_branch_id.describe(
		"Branch that finalize replaces. Defaults to the snapshot's source branch.",
	),
	finalize: z
		.boolean()
		.describe(
			"Replace the target branch with the restored data now. Default false.",
		)
		.optional(),
});

const snapshotFrequency = z.enum(["daily", "weekly", "monthly"]);

export const setScheduleInputSchema = z.strictObject({
	project_id: zod.zSetSnapshotSchedulePath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	branch_id: zod.zSetSnapshotSchedulePath.shape.branch_id.describe(
		pathInputDescriptions.branch_id,
	),
	schedule: z
		.array(
			z.strictObject({
				...zod.zBackupScheduleItem.shape,
				frequency: snapshotFrequency,
			}),
		)
		.describe("Schedule entries defining the backup frequency."),
});

export const createBranchTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "branches.create",
			id: publishedId("branches.create"),
			title: "Create branch",
			description:
				"Creates a branch from the parent's latest data, or only its schema with schema_only. For recovery, pass parent_lsn or parent_timestamp within its restore window. Adds a read-write compute unless no_compute and waits until ready. Returns no connection string; use {{postgres.connectionString}}.",
			inputSchema: createBranchInputSchema,
			outputSchema: output.Branch,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				path: "/projects/{project_id}/branches",
				stability: "stable",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(
			neon,
			{ project_id, compute, no_compute, schema_only, ...branch },
			signal,
		) =>
			neon.branches.create(
				{
					projectId: project_id,
					...branch,
					...(schema_only ? { init_source: "schema-only" } : {}),
					...(no_compute
						? { noCompute: true }
						: { compute: mapCompute(compute) }),
				},
				{ signal },
			),
	);

const branchConnectionOutputSchema = z.looseObject({
	branch: output.Branch.describe("Created branch."),
	endpoint: output.Endpoint.describe("Branch read-write compute."),
	connectionString: z.string().describe("Branch database connection string."),
});

export const createBranchAndConnectTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "branches.createAndConnect",
			id: publishedId("branches.createAndConnect"),
			title: "Create branch and connect",
			description:
				"Creates a branch with a read-write compute, waits until it is ready, and returns its connection string.",
			inputSchema: createBranchAndConnectInputSchema,
			outputSchema: branchConnectionOutputSchema,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				secretOutputFields: [
					{ path: "$.connectionString", kind: "setup" },
				],
				path: "/projects/{project_id}/branches",
				stability: "stable",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) =>
			neon.branches.createAndConnect(
				{
					projectId: input.project_id,
					name: input.name,
					parentId: input.parent_id,
					compute: mapCompute(input.compute),
					...(input.pooled === undefined
						? {}
						: { pooled: input.pooled }),
				},
				{ signal },
			),
	);

export const createProjectTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "projects.create",
			id: publishedId("projects.create"),
			title: "Create project",
			description:
				"Creates a project with a default branch and read-write compute and waits until it is ready. Returns no connection string; use {{postgres.connectionString}}.",
			inputSchema: createProjectInputSchema,
			outputSchema: output.Project,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				path: "/projects",
				stability: "stable",
				deprecated: false,
				tags: ["Project"],
			},
		},
		(neon, input, signal) => neon.projects.create(input, { signal }),
	);

const projectConnectionOutputSchema = z.looseObject({
	project: output.Project,
	connectionString: z
		.string()
		.describe("Default branch database connection string."),
});

export const createProjectAndConnectTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "projects.createAndConnect",
			id: publishedId("projects.createAndConnect"),
			title: "Create project and connect",
			description:
				"Creates a project, waits until its default branch is ready, and returns a connection string to it.",
			inputSchema: createProjectAndConnectInputSchema,
			outputSchema: projectConnectionOutputSchema,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				secretOutputFields: [
					{ path: "$.connectionString", kind: "setup" },
				],
				path: "/projects",
				stability: "stable",
				deprecated: false,
				tags: ["Project"],
			},
		},
		(neon, input, signal) =>
			neon.projects.createAndConnect(input, { signal }),
	);

export const getDefaultTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "branches.getDefault",
			id: publishedId("branches.getDefault"),
			title: "Get default branch",
			description:
				"Gets the project's default branch by its default flag, not its name.",
			inputSchema: getDefaultInputSchema,
			outputSchema: output.Branch,
			annotations: readAnnotations,
			requiresApproval: false,
			metadata: {
				method: "GET",
				readOnlySafe: true,
				path: "/projects/{project_id}/branches",
				stability: "stable",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) =>
			neon.branches.getDefault(
				{ projectId: input.project_id },
				{ signal },
			),
	);

export const resetFromParentTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "branches.resetFromParent",
			id: publishedId("branches.resetFromParent"),
			title: "Reset branch from parent",
			description:
				"Resets a branch to its parent's current state, discarding the branch's own changes. NEVER run autonomously: run it only when the user's own message asks for it and unambiguously identifies its target; otherwise ask first. preserve_under_name first saves the current state as a new branch. To restore a snapshot, use {{snapshots.restore}}.",
			inputSchema: resetFromParentInputSchema,
			outputSchema: output.Branch,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				path: "/projects/{project_id}/branches/{branch_id}/restore",
				stability: "stable",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) =>
			neon.branches.resetFromParent(
				{
					projectId: input.project_id,
					branchId: input.branch_id,
					...(input.preserve_under_name === undefined
						? undefined
						: { preserveUnderName: input.preserve_under_name }),
				},
				{ signal },
			),
	);

export const compareSchemaTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "branches.compareSchema",
			id: publishedId("branches.compareSchema"),
			title: "Compare database schema",
			description:
				"Diffs one database's SQL schema on a branch against another branch, by default its parent. lsn, timestamp, base_lsn, and base_timestamp are only for point-in-time comparisons.",
			inputSchema: compareSchemaInputSchema,
			outputSchema: output.BranchSchemaCompareResponse,
			annotations: readAnnotations,
			requiresApproval: false,
			metadata: {
				method: "GET",
				readOnlySafe: true,
				path: "/projects/{project_id}/branches/{branch_id}/compare_schema",
				stability: "stable",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) =>
			neon.branches.compareSchema(
				{
					projectId: input.project_id,
					branchId: input.branch_id,
					databaseName: input.database_name,
					...(input.base_branch_id === undefined
						? {}
						: { baseBranchId: input.base_branch_id }),
					...(input.lsn === undefined ? {} : { lsn: input.lsn }),
					...(input.timestamp === undefined
						? {}
						: { timestamp: input.timestamp }),
					...(input.base_lsn === undefined
						? {}
						: { baseLsn: input.base_lsn }),
					...(input.base_timestamp === undefined
						? {}
						: { baseTimestamp: input.base_timestamp }),
				},
				{ signal },
			),
	);

const connectionStringOutputSchema = z
	.string()
	.describe("A postgresql:// connection string.");

export const connectionStringTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "postgres.connectionString",
			id: publishedId("postgres.connectionString"),
			title: "Get connection string",
			description:
				"Returns a Postgres connection string with a role password; the branch needs a compute. Omitted inputs resolve like the SQL tools: default branch, neondb or the first database, and its owner. Call it after {{projects.create}} or {{branches.create}}, which return none.",
			inputSchema: connectionStringInputSchema,
			outputSchema: connectionStringOutputSchema,
			annotations: readAnnotations,
			requiresApproval: true,
			metadata: {
				method: "GET",
				readOnlySafe: false,
				secretOutputFields: [{ path: "$", kind: "setup" }],
				returnsOnlySecrets: true,
				path: "/projects/{project_id}/connection_uri",
				stability: "stable",
				deprecated: false,
				tags: ["Project"],
			},
		},
		async (neon, input, signal, context) => {
			const { endpoint_id, ...target } = input;
			const connection = await resolveConnection(
				neon,
				endpoint_id === undefined
					? target
					: { ...target, compute_id: endpoint_id },
				context,
				signal,
			);
			return connection.uri;
		},
	);

export const createRoleTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "postgres.roles.create",
			id: publishedId("postgres.roles.create"),
			title: "Create role",
			description:
				"Creates a Postgres role on a branch and returns its password. The default access, admin, joins neon_superuser: every database, creating databases and roles, bypassing row-level security, and it cannot be narrowed later. For least privilege pass read_only or read_write with database_name and schemas, covering the tables the database owner owns, now and later.",
			inputSchema: createRoleInputSchema,
			outputSchema: output.Role,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				secretOutputFields: [{ path: "$.password", kind: "setup" }],
				path: "/projects/{project_id}/branches/{branch_id}/roles",
				stability: "stable",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) => {
			const role = {
				projectId: input.project_id,
				branchId: input.branch_id,
				name: input.name,
				...(input.no_login === undefined
					? {}
					: { no_login: input.no_login }),
			};
			if (input.access === "read_only" || input.access === "read_write") {
				return neon.postgres.roles.create(
					{
						...role,
						access: input.access,
						...(input.database_name === undefined
							? {}
							: { databaseName: input.database_name }),
						...(input.schemas === undefined
							? {}
							: { schemas: input.schemas }),
					},
					{ signal },
				);
			}
			return neon.postgres.roles.create(role, { signal });
		},
	);

const updateRoleInputSchema = z.strictObject({
	project_id: zod.zUpdateProjectBranchRolePath.shape.project_id.describe(
		pathInputDescriptions.project_id,
	),
	branch_id: zod.zUpdateProjectBranchRolePath.shape.branch_id.describe(
		pathInputDescriptions.branch_id,
	),
	role_name: zod.zUpdateProjectBranchRolePath.shape.role_name,
	type: zod.zUpdateProjectBranchRoleBody.shape.role.shape.type,
	idempotency_key:
		zod.zUpdateProjectBranchRoleHeaders.shape[
			"X-Neon-Idempotency-Key"
		].optional(),
});

export const updateRoleTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "postgres.roles.update",
			id: publishedId("postgres.roles.update"),
			title: "Switch role authentication",
			description:
				toolDescriptions["postgres.roles.update"] ??
				"Switches a role between password and OIDC authentication.",
			inputSchema: updateRoleInputSchema,
			outputSchema: output.Role,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "PATCH",
				readOnlySafe: false,
				secretOutputFields: [{ path: "$.password", kind: "setup" }],
				returnsOnlySecrets: true,
				path: "/projects/{project_id}/branches/{branch_id}/roles/{role_name}",
				stability: "beta",
				deprecated: false,
				tags: ["Branch"],
			},
		},
		(neon, input, signal) =>
			neon.postgres.roles.update(
				{
					projectId: input.project_id,
					branchId: input.branch_id,
					roleName: input.role_name,
					type: input.type,
					...(input.idempotency_key === undefined
						? {}
						: { idempotencyKey: input.idempotency_key }),
				},
				{ signal },
			),
	);

export const restoreSnapshotTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "snapshots.restore",
			id: publishedId("snapshots.restore"),
			title: "Restore snapshot",
			description:
				"Restores a snapshot into a new branch and waits until it is ready. finalize true replaces target_branch_id (default: the snapshot's source branch) with it. NEVER finalize autonomously: finalize only when the user's own message asks for it and unambiguously identifies its target; otherwise ask first. Swap in later with {{branches.finalizeRestore}}.",
			inputSchema: restoreSnapshotInputSchema,
			outputSchema: output.Branch,
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "POST",
				readOnlySafe: false,
				path: "/projects/{project_id}/snapshots/{snapshot_id}/restore",
				stability: "stable",
				deprecated: false,
				tags: ["Snapshot"],
			},
		},
		(neon, input, signal) =>
			neon.snapshots.restore(
				{
					projectId: input.project_id,
					snapshotId: input.snapshot_id,
					name: input.name,
					targetBranchId: input.target_branch_id,
					finalize: input.finalize,
				},
				{ signal },
			),
	);

export const setScheduleTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "snapshots.setSchedule",
			id: publishedId("snapshots.setSchedule"),
			title: "Set snapshot schedule",
			description: "Replaces a branch's automatic snapshot schedule.",
			inputSchema: setScheduleInputSchema,
			outputSchema: z.null(),
			annotations: writeAnnotations,
			requiresApproval: true,
			metadata: {
				method: "PUT",
				readOnlySafe: false,
				path: "/projects/{project_id}/branches/{branch_id}/backup_schedule",
				stability: "stable",
				deprecated: false,
				tags: ["Snapshot"],
			},
		},
		(neon, input, signal) =>
			neon.snapshots.setSchedule(
				{
					projectId: input.project_id,
					branchId: input.branch_id,
					schedule: input.schedule,
				},
				{ signal },
			),
	);
