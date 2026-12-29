import { randomUUID } from "node:crypto";
import {
	type Branch,
	NeonAbortError,
	type NeonClient,
	NeonClientError,
	type Operation,
} from "@neon/sdk";
import * as z from "zod";
import {
	bindTool,
	publishedId,
	type ToolClientOptions,
} from "../../ergonomic/bind.js";
import {
	DATABASE_NAME_DESCRIPTION,
	defaultDatabase,
	projectIdField,
	sqlMetadata,
} from "./connection.js";
import {
	runTransaction,
	sqlRowsOutputSchema,
	sqlWriteAnnotations,
} from "./run.js";

/** Splits on every `;`, including one inside a string literal or function body. */
export const splitSqlStatements = (sql: string): string[] =>
	sql.split(";").filter(Boolean);

// Cleanup outlives the caller's wait budget and signal: a branch still provisioning
// cannot be deleted, and leaving it behind is the failure this guards against.
const CLEANUP_WAIT_MS = 60_000;

const discardTemporaryBranch = async (
	neonClient: NeonClient<true>,
	projectId: string,
	branchId: string,
	operations: readonly Operation[],
) => {
	try {
		await neonClient.operations.waitFor(
			{ operations },
			{ timeoutMs: CLEANUP_WAIT_MS },
		);
	} catch {
		// Provisioning that failed or was cancelled still leaves a branch to delete.
	}
	try {
		await neonClient.branches.delete(
			{ projectId, branchId },
			{ waitForReadiness: false },
		);
	} catch {
		// The original failure is the one to report; the branch name marks an orphan.
	}
};

/** Only the id is checked: `waitFor` checks the operations, once cleanup knows the branch. */
function assertCreatedBranch(
	body: unknown,
): asserts body is { branch: Branch; operations: Operation[] } {
	if (
		typeof body !== "object" ||
		body === null ||
		!("branch" in body) ||
		typeof body.branch !== "object" ||
		body.branch === null ||
		!("id" in body.branch) ||
		typeof body.branch.id !== "string" ||
		body.branch.id === ""
	) {
		throw new NeonClientError(
			"The Neon API answered a branch creation without the branch's id.",
		);
	}
}

/**
 * Creates a branch with a 0.25 CU read-write compute and runs `use` on it once
 * it is ready. If waiting for readiness or `use` fails, the branch is deleted and
 * the original error is rethrown, so the id is recorded before any wait starts.
 */
export const withTemporaryBranch = async <T>(
	neonClient: NeonClient<true>,
	projectId: string,
	name: string | undefined,
	signal: AbortSignal | undefined,
	use: (branch: Branch) => Promise<T>,
): Promise<T> => {
	const cancelled = () => {
		if (signal?.aborted) {
			throw new NeonAbortError("The call was aborted by its signal.", {
				cause: signal.reason,
			});
		}
	};
	cancelled();
	// `branches.create` does not return the operations that cleanup has to wait for. The
	// signal is left out because a cancelled request can still create the branch, whose id
	// would then be lost.
	const created = await neonClient.request({
		method: "POST",
		path: `/projects/${encodeURIComponent(projectId)}/branches`,
		body: {
			...(name === undefined ? {} : { branch: { name } }),
			endpoints: [
				{
					type: "read_write",
					autoscaling_limit_min_cu: 0.25,
					autoscaling_limit_max_cu: 0.25,
				},
			],
		},
	});
	assertCreatedBranch(created);
	try {
		cancelled();
		await neonClient.operations.waitFor(
			{ operations: created.operations },
			{ signal },
		);
		return await use(created.branch);
	} catch (error) {
		await discardTemporaryBranch(
			neonClient,
			projectId,
			created.branch.id,
			created.operations,
		);
		throw error;
	}
};

// The `mcp-migration-` prefix is how the Neon MCP server finds orphaned branches.
const migrationBranchName = () =>
	`mcp-migration-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;

export const prepareMigrationInputSchema = z.strictObject({
	migration_sql: z
		.string()
		.describe(
			"The migration SQL. It is split on every semicolon, including one inside a string or function body.",
		),
	project_id: projectIdField,
	database_name: z.string().optional().describe(DATABASE_NAME_DESCRIPTION),
});

export const completeMigrationInputSchema = z.strictObject({
	migration_id: z
		.string()
		.describe("The migration_id from {{migrations.prepare}}."),
	migration_sql: z
		.string()
		.describe("The exact migration_sql from {{migrations.prepare}}."),
	database_name: z
		.string()
		.describe("The exact database_name from {{migrations.prepare}}."),
	project_id: z
		.string()
		.describe("The exact project_id from {{migrations.prepare}}."),
	temporary_branch_id: z.string().describe("The temporary branch to delete."),
	parent_branch_id: z
		.string()
		.describe("The branch the migration is applied to."),
	apply_changes: z
		.boolean()
		.default(true)
		.describe(
			"Apply the migration to the parent branch. false only deletes the temporary branch.",
		),
});

const prepareMigrationOutputSchema = z.looseObject({
	complete: z
		.looseObject({
			migration_id: z.string(),
			migration_sql: z.string(),
			database_name: z.string(),
			project_id: z.string(),
			temporary_branch_id: z.string(),
			parent_branch_id: z.string(),
		})
		.describe("The values that apply or discard the migration."),
	temporary_branch: z
		.looseObject({
			id: z.string(),
			name: z.string(),
			parent_id: z.string(),
		})
		.describe("The branch the migration ran on."),
	migration_result: z
		.array(sqlRowsOutputSchema)
		.describe("Rows per statement."),
});

export const prepareMigrationTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "migrations.prepare",
			id: publishedId("migrations.prepare"),
			title: "Prepare Database Migration",
			description:
				"Applies a schema change on a new temporary branch and returns a migration_id. Test it there with {{sql.run}}, then always call {{migrations.complete}} with the response's complete object so the branch is deleted.",
			inputSchema: prepareMigrationInputSchema,
			outputSchema: prepareMigrationOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
			requiresApproval: true,
			metadata: sqlMetadata(false),
		},
		async (neonClient, input, signal, context) => {
			const projectId = input.project_id;
			return withTemporaryBranch(
				neonClient,
				projectId,
				migrationBranchName(),
				signal,
				async (branch) => {
					const parentBranchId = branch.parent_id;
					if (parentBranchId === undefined) {
						throw new NeonClientError(
							`Temporary branch ${branch.id} has no parent branch`,
						);
					}
					const databaseName =
						input.database_name ??
						(
							await defaultDatabase(
								neonClient,
								{ projectId, branchId: branch.id },
								signal,
							)
						).name;
					const migrationResult = await runTransaction(
						neonClient,
						{
							project_id: projectId,
							branch_id: branch.id,
							database_name: databaseName,
						},
						splitSqlStatements(input.migration_sql),
						context,
						signal,
					);
					return {
						complete: {
							migration_id: randomUUID(),
							migration_sql: input.migration_sql,
							database_name: databaseName,
							project_id: projectId,
							temporary_branch_id: branch.id,
							parent_branch_id: parentBranchId,
						},
						temporary_branch: {
							id: branch.id,
							name: branch.name,
							parent_id: parentBranchId,
						},
						migration_result: migrationResult,
					};
				},
			);
		},
	);

const completeMigrationOutputSchema = z.looseObject({
	applied: z
		.boolean()
		.describe("Whether the migration ran on the parent branch."),
	migrationResult: z.array(sqlRowsOutputSchema).nullish(),
	deletedBranchId: z.string().nullish(),
	cleanupError: z
		.string()
		.nullish()
		.describe("Set when the temporary branch could not be deleted."),
});

export const completeMigrationTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "migrations.complete",
			id: publishedId("migrations.complete"),
			title: "Complete Database Migration",
			description:
				"Applies or discards a prepared migration and deletes the temporary branch. NEVER run autonomously: run it only when the user's own message asks for it and unambiguously identifies its target; otherwise ask first. Pass the complete object from {{migrations.prepare}}; apply_changes false discards.",
			inputSchema: completeMigrationInputSchema,
			outputSchema: completeMigrationOutputSchema,
			annotations: sqlWriteAnnotations,
			requiresApproval: true,
			metadata: sqlMetadata(false),
		},
		async (neonClient, input, signal, context) => {
			const migrationResult = input.apply_changes
				? await runTransaction(
						neonClient,
						{
							project_id: input.project_id,
							branch_id: input.parent_branch_id,
							database_name: input.database_name,
						},
						splitSqlStatements(input.migration_sql),
						context,
						signal,
					)
				: undefined;

			let cleanupError: string | undefined;
			try {
				await neonClient.branches.delete(
					{
						projectId: input.project_id,
						branchId: input.temporary_branch_id,
					},
					{ signal },
				);
			} catch (error) {
				cleanupError =
					error instanceof Error ? error.message : String(error);
			}

			return {
				applied: input.apply_changes,
				...(cleanupError === undefined
					? { deletedBranchId: input.temporary_branch_id }
					: { cleanupError }),
				...(migrationResult === undefined ? {} : { migrationResult }),
			};
		},
	);
