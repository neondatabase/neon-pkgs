import type yargs from "yargs";
import type { ProjectScopeProps } from "../types.js";
import { fillSingleProject } from "../utils/enrichers.js";
import { writer } from "../writer.js";

const OPERATIONS_FIELDS = ["id", "action", "status", "created_at"] as const;

const OPERATION_DETAIL_FIELDS = [
	"id",
	"action",
	"status",
	"branch_id",
	"endpoint_id",
	"error",
	"failures_count",
	"retry_at",
	"total_duration_ms",
	"created_at",
	"updated_at",
] as const;

export const command = "operations";
export const describe = "Manage operations";
export const aliases = ["operation"];
export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 operations <sub-command> [options]")
		.options({
			"project-id": {
				describe: "Project ID (default: NEON_PROJECT_ID, else .neon)",
				type: "string",
			},
		})
		.middleware(fillSingleProject as any)
		.command(
			"list",
			"List operations",
			(yargs) => yargs,
			(args) => list(args as any),
		)
		.command(
			"get <id>",
			"Get an operation",
			(yargs) => yargs,
			(args) => get(args as any),
		);

export const handler = (args: yargs.Argv) => {
	return args;
};

export const list = async (props: ProjectScopeProps & { limit: number }) => {
	const { data } = await props.apiClient.listProjectOperations({
		projectId: props.projectId,
		limit: props.limit,
	});
	writer(props).end(data.operations, {
		fields: OPERATIONS_FIELDS,
	});
};

export const get = async (props: ProjectScopeProps & { id: string }) => {
	const { fromSdkError, getNeonClient } = await import("../neon_client.js");
	const operation = await getNeonClient(props)
		.operations.get({ projectId: props.projectId, operationId: props.id })
		.catch((error: unknown) => {
			throw fromSdkError(error, props.apiHost);
		});
	writer(props).end(operation, {
		fields: OPERATION_DETAIL_FIELDS,
	});
};
