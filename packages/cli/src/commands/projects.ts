import type {
	Organization,
	Project,
	ProjectCreateRequest,
	ProjectListItem,
	ProjectUpdateRequest,
} from "@neon/sdk";
import chalk from "chalk";
import prompts, { type InitialReturnValue } from "prompts";
import type yargs from "yargs";
import {
	isNeonApiError,
	messageFromBody,
	projectKeyNote,
	scopedKeyProject,
} from "../api.js";
import { readContextFile, updateContextFile } from "../context.js";
import { canPrompt } from "../env.js";
import { log } from "../log.js";
import {
	projectCreateRequest,
	projectUpdateRequest,
} from "../parameters.gen.js";
import type { CommonProps, IdOrNameProps } from "../types.js";
import { getCliName } from "../utils/cli_name.js";
import { getComputeUnits } from "../utils/compute_units.js";
import { psql } from "../utils/psql.js";
import { writer } from "../writer.js";

export const PROJECT_FIELDS = [
	"id",
	"name",
	"region_id",
	"created_at",
] as const;

export const RECOVERABLE_PROJECT_FIELDS = [
	"id",
	"name",
	"recoverable_until",
	"deleted_at",
	"region_id",
	"created_at",
] as const;

export const REGIONS = [
	"aws-us-west-2",
	"aws-ap-southeast-1",
	"aws-ap-southeast-2",
	"aws-eu-central-1",
	"aws-us-east-2",
	"aws-us-east-1",
	"azure-eastus2",
];

const PROJECTS_LIST_LIMIT = 100;

export const pgVersionOption = {
	describe:
		"Major PostgreSQL version (14–19). Version 19 is available only in regions where it has been enabled.",
	type: "number" as const,
	choices: [14, 15, 16, 17, 18, 19],
	requiresArg: true,
};

export const command = "projects";
export const describe = "Manage projects";
export const aliases = ["project"];
export const builder = (argv: yargs.Argv) => {
	return argv
		.usage("$0 projects <sub-command> [options]")
		.middleware((args: any) => {
			// Provide alias for analytics
			args.projectId = args.id;
		})
		.command(
			"list",
			"List projects",
			(yargs) =>
				yargs.options({
					"org-id": {
						describe: "List projects of a given organization",
						type: "string",
					},
					"recoverable-only": {
						describe:
							"List only deleted projects within their deletion grace period",
						type: "boolean",
					},
				}),
			async (args) => {
				await handleMissingOrgId(args as any, list);
			},
		)
		.command(
			"create",
			"Create a project",
			(yargs) =>
				yargs.options({
					secrets: {
						describe:
							"Include connection credentials in command output. Use --no-secrets to omit them",
						type: "boolean",
						default: true,
					},
					"block-public-connections": {
						describe:
							projectCreateRequest[
								"project.settings.block_public_connections"
							].description,
						type: "boolean",
					},
					"block-vpc-connections": {
						describe:
							projectCreateRequest[
								"project.settings.block_vpc_connections"
							].description,
						type: "boolean",
					},
					hipaa: {
						describe:
							projectCreateRequest["project.settings.hipaa"]
								.description,
						type: "boolean",
					},
					name: {
						describe:
							projectCreateRequest["project.name"].description,
						type: "string",
					},
					"region-id": {
						describe: `The region ID. Possible values: ${REGIONS.join(", ")}`,
						type: "string",
					},
					"org-id": {
						describe: "The project's organization ID",
						type: "string",
					},
					psql: {
						type: "boolean",
						describe: "Connect to a new project via psql",
						default: false,
					},
					fallback: {
						type: "boolean",
						describe:
							"Force the embedded TypeScript psql fallback (for testing)",
						default: false,
						hidden: true,
					},
					database: {
						describe:
							projectCreateRequest["project.branch.database_name"]
								.description,
						type: "string",
					},
					role: {
						describe:
							projectCreateRequest["project.branch.role_name"]
								.description,
						type: "string",
					},
					"pg-version": pgVersionOption,
					"set-context": {
						type: "boolean",
						describe: "Set the current context to the new project",
						default: false,
					},
					cu: {
						describe:
							'The number of Compute Units. Could be a fixed size (e.g. "2") or a range delimited by a dash (e.g. "0.5-3").',
						type: "string",
					},
				}),
			async (args) => {
				await handleMissingOrgId(args as any, create);
			},
		)
		.command(
			"update <id>",
			"Update a project",
			(yargs) =>
				yargs.options({
					"block-vpc-connections": {
						describe:
							projectUpdateRequest[
								"project.settings.block_vpc_connections"
							].description +
							" Use --block-vpc-connections=false to set the value to false.",
						type: "boolean",
					},
					"block-public-connections": {
						describe:
							projectUpdateRequest[
								"project.settings.block_public_connections"
							].description +
							" Use --block-public-connections=false to set the value to false.",
						type: "boolean",
					},
					hipaa: {
						describe:
							projectUpdateRequest["project.settings.hipaa"]
								.description,
						type: "boolean",
					},
					cu: {
						describe:
							'The number of Compute Units. Could be a fixed size (e.g. "2") or a range delimited by a dash (e.g. "0.5-3").',
						type: "string",
					},
					name: {
						describe:
							projectUpdateRequest["project.name"].description,
						type: "string",
					},
					"enable-logical-replication": {
						describe:
							"Enable logical replication for all project endpoints. This suspends active endpoints and cannot be disabled.",
						type: "boolean",
					},
					yes: {
						type: "boolean",
						default: false,
						describe:
							"Skip the confirmation prompt when enabling logical replication.",
					},
				}),
			async (args) => {
				await update(args as any);
			},
		)
		.command(
			"delete <id>",
			"Delete a project",
			(yargs) => yargs,
			async (args) => {
				await deleteProject(args as any);
			},
		)
		.command(
			"recover <id>",
			"Recovers a deleted project during the deletion grace period",
			(yargs) => yargs,
			async (args) => {
				await recover(args as any);
			},
		)
		.command(
			"get <id>",
			"Get a project",
			(yargs) => yargs,
			async (args) => {
				await get(args as any);
			},
		);
};
export const handler = (args: yargs.Argv) => {
	return args;
};

type ProjectPage = {
	data: {
		projects: ProjectListItem[];
		pagination?: { cursor?: string };
	};
};

const listAll = async (
	fetchPage: (cursor: string | undefined) => Promise<ProjectPage>,
) => {
	const result: ProjectListItem[] = [];
	let cursor: string | undefined;
	let end = false;
	while (!end) {
		const { data } = await fetchPage(cursor);
		result.push(...data.projects);
		cursor = data.pagination?.cursor;
		log.debug(
			"Got %d projects, with cursor: %s",
			data.projects.length,
			cursor,
		);
		if (data.projects.length < PROJECTS_LIST_LIMIT) {
			end = true;
		}
	}

	return result;
};

/** A project list row, or the project a project-scoped key reaches, read with `GET /projects/{id}`. */
type ListedProject = Omit<ProjectListItem, "active_time">;

const projectColumns = (props: Pick<CommonProps, "contextFile">) => {
	const current = readContextFile(props.contextFile).projectId;
	return {
		name: (project: ListedProject) =>
			project.id === current
				? `${chalk.green("[current]")} ${project.name}`
				: project.name,
	};
};

const list = async (
	props: CommonProps & { orgId?: string; recoverableOnly?: boolean },
) => {
	const query = (cursor: string | undefined) => ({
		limit: PROJECTS_LIST_LIMIT,
		org_id: props.orgId,
		recoverable: props.recoverableOnly,
		cursor,
	});
	const includeShared = !props.orgId && !props.recoverableOnly;

	const ownedRequest = listAll((cursor) =>
		props.apiClient.listProjects(query(cursor)),
	);
	// Aborted when the owned list fails: after org-id recovery the CLI exits only once
	// every request has settled, so a stalled shared request would hold it open.
	const sharedAbort = new AbortController();
	const sharedRequest = includeShared
		? listAll((cursor) =>
				props.apiClient.listSharedProjects(query(cursor), {
					signal: sharedAbort.signal,
				}),
			)
		: undefined;
	// Read after the owned list; this only stops an unread rejection from crashing the process.
	sharedRequest?.catch(() => undefined);

	let ownedProjects: ListedProject[];
	try {
		ownedProjects = await ownedRequest;
	} catch (err) {
		const scoped = props.recoverableOnly
			? undefined
			: scopedKeyProject(err);
		try {
			if (scoped === undefined) throw err;
			ownedProjects = [
				(await props.apiClient.getProject(scoped)).data.project,
			];
		} catch (ownedErr) {
			sharedAbort.abort();
			throw ownedErr;
		}
		log.info(projectKeyNote(scoped));
	}
	const sharedProjects = (await sharedRequest) ?? [];

	const out = writer(props);
	const renderColumns = projectColumns(props);

	out.write(ownedProjects, {
		fields: props.recoverableOnly
			? RECOVERABLE_PROJECT_FIELDS
			: PROJECT_FIELDS,
		title: "Projects",
		emptyMessage: props.recoverableOnly
			? "You don't have any recoverable projects."
			: "You don't have any projects yet. See how to create a new project:\n> neon projects create --help",
		renderColumns,
	});

	if (includeShared) {
		out.write(sharedProjects, {
			fields: PROJECT_FIELDS,
			title: "Shared with you",
			emptyMessage: "No projects have been shared with you",
			renderColumns,
		});
	}

	out.end();
};

const create = async (
	props: CommonProps & {
		blockPublicConnections?: boolean;
		blockVpcConnections?: boolean;
		name?: string;
		regionId?: string;
		cu?: string;
		orgId?: string;
		database?: string;
		role?: string;
		pgVersion?: number;
		psql: boolean;
		fallback: boolean;
		setContext: boolean;
		secrets: boolean;
		hipaa?: boolean;
		"--"?: string[];
	},
) => {
	const project: ProjectCreateRequest["project"] = {};
	if (props.hipaa !== undefined) {
		if (!project.settings) {
			project.settings = {};
		}
		project.settings.hipaa = props.hipaa;
	}
	if (props.blockPublicConnections !== undefined) {
		if (!project.settings) {
			project.settings = {};
		}
		project.settings.block_public_connections =
			props.blockPublicConnections;
	}
	if (props.blockVpcConnections !== undefined) {
		if (!project.settings) {
			project.settings = {};
		}
		project.settings.block_vpc_connections = props.blockVpcConnections;
	}
	if (props.name) {
		project.name = props.name;
	}
	if (props.regionId) {
		project.region_id = props.regionId;
	}
	if (props.orgId) {
		project.org_id = props.orgId;
	}
	project.branch = {};
	if (props.database) {
		project.branch.database_name = props.database;
	}
	if (props.role) {
		project.branch.role_name = props.role;
	}
	if (props.pgVersion !== undefined) {
		project.pg_version = props.pgVersion;
	}
	if (props.cu) {
		project.default_endpoint_settings = props.cu
			? getComputeUnits(props.cu)
			: undefined;
	}
	const { data } = await props.apiClient.createProject({
		project,
	});

	if (props.setContext) {
		updateContextFile(props.contextFile, {
			projectId: data.project.id,
		});
	}

	const out = writer(props);
	if (
		!props.secrets &&
		(props.output === "json" || props.output === "yaml")
	) {
		// The writer flattens a single JSON/YAML chunk.
		out.write(
			{ project: data.project },
			{ fields: ["project"], title: "Project" },
		);
	} else {
		out.write(data.project, { fields: PROJECT_FIELDS, title: "Project" });
		if (props.secrets) {
			out.write(data.connection_uris, {
				fields: ["connection_uri"],
				title: "Connection URIs",
			});
		}
	}
	out.end();

	if (props.psql) {
		const connection_uri = data.connection_uris[0].connection_uri;
		const psqlArgs = props["--"];
		await psql(connection_uri, psqlArgs, {
			mode: props.fallback ? "ts" : "auto",
		});
	}
};

const deleteProject = async (props: CommonProps & IdOrNameProps) => {
	const { data } = await props.apiClient.deleteProject(props.id);
	writer(props).end(data.project, {
		fields: PROJECT_FIELDS,
	});
};

const update = async (
	props: CommonProps &
		IdOrNameProps & {
			name?: string;
			cu?: string;
			blockVpcConnections?: boolean;
			blockPublicConnections?: boolean;
			hipaa?: boolean;
			enableLogicalReplication?: boolean;
			yes: boolean;
		},
) => {
	const project: ProjectUpdateRequest["project"] = {};
	if (props.enableLogicalReplication !== undefined) {
		if (!props.enableLogicalReplication) {
			throw new Error(
				"Logical replication cannot be disabled once it has been enabled.",
			);
		}
		if (!props.yes) {
			if (!canPrompt(props)) {
				throw new Error(
					"No interactive terminal. Enabling logical replication requires confirmation; re-run interactively or pass --yes.",
				);
			}
			const { proceed } = await prompts({
				onState: onPromptState,
				type: "confirm",
				name: "proceed",
				message:
					"Enable logical replication? This suspends active endpoints and cannot be undone.",
				initial: false,
			});
			if (!proceed) {
				log.info("Logical replication was not enabled.");
				return;
			}
		}
		project.settings = {
			enable_logical_replication: true,
		};
	}
	if (props.hipaa !== undefined) {
		if (!project.settings) {
			project.settings = {};
		}
		project.settings.hipaa = props.hipaa;
	}
	if (props.blockPublicConnections !== undefined) {
		if (!project.settings) {
			project.settings = {};
		}
		project.settings.block_public_connections =
			props.blockPublicConnections;
	}
	if (props.blockVpcConnections !== undefined) {
		if (!project.settings) {
			project.settings = {};
		}
		project.settings.block_vpc_connections = props.blockVpcConnections;
	}
	if (props.name) {
		project.name = props.name;
	}
	if (props.cu) {
		project.default_endpoint_settings = props.cu
			? getComputeUnits(props.cu)
			: undefined;
	}

	const { data } = await props.apiClient.updateProject(props.id, {
		project,
	});

	writer(props).end(data.project, { fields: PROJECT_FIELDS });
};

const recover = async (props: CommonProps & IdOrNameProps) => {
	const { data } = await props.apiClient.recoverProject(props.id);
	writer(props).end(data.project, { fields: PROJECT_FIELDS });
};

const get = async (props: CommonProps & IdOrNameProps) => {
	const { data } = await props.apiClient.getProject(props.id);
	if (props.output === "json" || props.output === "yaml") {
		writer(props).end(data.project, { fields: PROJECT_FIELDS });
		return;
	}
	writer(props).end(projectDetails(data.project), {
		fields: PROJECT_DETAIL_FIELDS,
		humanTitle: "Project",
	});
};

const PROJECT_DETAIL_FIELDS = [
	"name",
	"id",
	"region_id",
	"postgres_version",
	"organization",
	"default_compute",
	"history_retention",
	"created_at",
	"updated_at",
] as const;

/** Table-only view of a project; the field names become the row labels. */
const projectDetails = (
	project: Project,
): Partial<
	Record<(typeof PROJECT_DETAIL_FIELDS)[number], string | number>
> => ({
	name: project.name,
	id: project.id,
	region_id: project.region_id,
	postgres_version: project.pg_version,
	organization: project.org_id,
	default_compute: formatComputeRange(project.default_endpoint_settings),
	history_retention:
		project.history_retention_seconds === undefined
			? undefined
			: formatDuration(project.history_retention_seconds),
	created_at: project.created_at,
	updated_at: project.updated_at,
});

const formatComputeRange = (
	settings: Project["default_endpoint_settings"],
): string | undefined => {
	const min = settings?.autoscaling_limit_min_cu;
	const max = settings?.autoscaling_limit_max_cu;
	if (min === undefined || max === undefined) {
		return undefined;
	}
	return min === max ? `${min} CU` : `${min}-${max} CU`;
};

const DURATION_UNITS = [
	["day", 86_400],
	["hour", 3_600],
	["minute", 60],
] as const;

export const formatDuration = (seconds: number): string => {
	for (const [unit, size] of DURATION_UNITS) {
		if (seconds > 0 && seconds % size === 0) {
			const count = seconds / size;
			return `${count} ${unit}${count === 1 ? "" : "s"}`;
		}
	}
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
};

const handleMissingOrgId = async (
	args: CommonProps,
	cmd: (props: any) => Promise<void>,
) => {
	try {
		await cmd(args as any);
	} catch (err) {
		if (isOrgIdError(err)) {
			const orgId = await selectOrg(args as any);
			await cmd({ ...args, orgId });
		} else {
			throw err;
		}
	}
};

const isOrgIdError = (err: any) => {
	return (
		isNeonApiError(err) &&
		err.status === 400 &&
		messageFromBody(err.data)?.includes("org_id is required")
	);
};

const selectOrg = async (props: CommonProps) => {
	const {
		data: { organizations },
	} = await props.apiClient.getCurrentUserOrganizations();

	if (!organizations?.length) {
		throw new Error(
			`You don't belong to any organizations. Please create an organization first.`,
		);
	}

	if (!canPrompt(props)) {
		if (organizations.length === 1) {
			return organizations[0].id;
		}
		// Org IDs only: thrown messages go to `CLI Error` telemetry, and org names are user-written.
		// Leading with "No interactive terminal." classifies the error as NON_INTERACTIVE.
		throw new Error(
			`No interactive terminal. Multiple organizations found; pass --org-id with one of: ${organizations
				.map((org: Organization) => org.id)
				.join(", ")}`,
		);
	}

	const { orgId } = await prompts({
		onState: onPromptState,
		type: "select",
		name: "orgId",
		message: `What organization would you like to use?`,
		choices: organizations.map((org: Organization) => ({
			title: `${org.name} (${org.id})`,
			value: org.id,
		})),
		initial: 0,
	});

	const { save } = await prompts({
		onState: onPromptState,
		type: "confirm",
		name: "save",
		message: `Would you like to use this organization by default?`,
		initial: true,
	});

	if (save) {
		updateContextFile(props.contextFile, { orgId });

		writer(props).text(`
The organization ID has been saved in ${props.contextFile}

If you'd like to change the default organization later, use

    ${getCliName()} link --org-id <org_id>

Or to clear the context file and forget the default organization

    ${getCliName()} link --clear

`);
	}

	return orgId;
};

const onPromptState = (state: {
	value: InitialReturnValue;
	aborted: boolean;
	exited: boolean;
}) => {
	if (state.aborted) {
		// If we don't re-enable the terminal cursor before exiting
		// the program, the cursor will remain hidden
		process.stdout.write("\x1B[?25h");
		process.stdout.write("\n");
		process.exit(1);
	}
};
