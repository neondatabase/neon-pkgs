import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Config, NeonApi } from "@neon/config";
import { apply, loadConfigFromFile } from "@neon/config-runtime";
import { credentialInputs } from "@neon-internals/cli-core/auth_selection";
import open from "open";
import prompts from "prompts";
import type yargs from "yargs";
import { getApiClient } from "../api.js";
import {
	type ClaimableCapability,
	ClaimableClient,
	ClaimableServiceError,
	DEFAULT_CLAIMABLE_ORIGIN,
} from "../claimable/api.js";
import {
	assertionHasExpired,
	listClaimableCredentials,
	readClaimableCredentials,
	readLinkedClaimableCredentials,
	removeClaimableCredentials,
	type StoredClaimableCredentials,
	writeClaimableCredentials,
} from "../claimable/state.js";
import {
	type ClaimableDataApiCreateBody,
	type ClaimableRealtimeOptions,
	claimableDataApiCreateBody,
	claimableRealtimeOptions,
	declaredNeonServices,
	realtimeOriginsPolicy,
} from "../config_services.js";
import { applyContext, contextBranch, readContextFile } from "../context.js";
import { canPrompt, isCi } from "../env.js";
import { resolveEnvFilePath } from "../env_file.js";
import { log } from "../log.js";
import {
	deprecatedServiceMessage,
	NEON_SERVICES,
	type NeonService,
	parseServices,
	servicesFlagValue,
	servicesOption,
} from "../neon_services.js";
import { projectConfigPath } from "../project.js";
import type { CommonProps } from "../types.js";
import { getCliName } from "../utils/cli_name.js";
import { noPassthrough } from "../utils/flags.js";
import { writer } from "../writer.js";
import { pull } from "./env.js";

type ClaimProps = {
	_: (string | number)[];
	output: "yaml" | "json" | "table";
	configDir: string;
	contextFile: string;
	claimableHost: string;
	profile?: string;
	apiKey: string;
	projectId?: string;
};

type CreateProps = ClaimProps & {
	services?: readonly ClaimService[];
	regionId?: string;
	projectName?: string;
	config?: string;
	file?: string;
	envPull: boolean;
	dataApi?: ClaimableDataApiCreateBody;
	realtime?: ClaimableRealtimeOptions;
	/** Applied to the created branch, when a function in neon.ts chooses Realtime's origins. */
	originsPolicy?: Config;
	/** Working directory for the dotenv file and `env pull`. Defaults to cwd. */
	cwd?: string;
	/** Injected NeonApi adapter (tests). */
	runtimeApi?: NeonApi;
	/** Injected Management API client (tests). */
	apiClient?: CommonProps["apiClient"];
};

type AcceptProps = ClaimProps & {
	open: boolean;
};

type DeleteProps = ClaimProps & {
	yes: boolean;
};

/** Claimable projects have no Lakebase Search capability; search applies through `config apply`. */
const CLAIM_SERVICES = NEON_SERVICES.filter(
	(service): service is Exclude<NeonService, "search"> =>
		service !== "search",
);
type ClaimService = (typeof CLAIM_SERVICES)[number];

const CAPABILITY_FOR_SERVICE: Readonly<
	Record<ClaimService, ClaimableCapability>
> = {
	postgres: "postgres",
	auth: "auth",
	"data-api": "data_api",
	functions: "functions",
	"object-storage": "storage",
	"ai-gateway": "ai_gateway",
	realtime: "realtime",
};

const CAPABILITY_ORDER: readonly ClaimableCapability[] = [
	"postgres",
	"data_api",
	"auth",
	"storage",
	"functions",
	"ai_gateway",
	"realtime",
];

const SERVICE_FOR_CAPABILITY: Readonly<
	Record<ClaimableCapability, NeonService>
> = {
	postgres: "postgres",
	auth: "auth",
	data_api: "data-api",
	functions: "functions",
	storage: "object-storage",
	ai_gateway: "ai-gateway",
	realtime: "realtime",
};

const isClaimableCapability = (value: string): value is ClaimableCapability =>
	value in SERVICE_FOR_CAPABILITY;

const cliServiceName = (capability: string): string =>
	isClaimableCapability(capability)
		? SERVICE_FOR_CAPABILITY[capability]
		: capability;

export const claimableCapabilities = (
	services: readonly ClaimService[],
): ClaimableCapability[] => {
	const requested = new Set<ClaimableCapability>(["postgres"]);
	for (const service of services) {
		requested.add(CAPABILITY_FOR_SERVICE[service]);
	}
	return CAPABILITY_ORDER.filter((capability) => requested.has(capability));
};

const loadCreatePolicy = async (
	explicitPath: string | undefined,
	contextFile: string | undefined,
): Promise<{ path: string; config: Config } | undefined> => {
	const path =
		explicitPath ?? projectConfigPath(contextFile ? { contextFile } : {});
	if (!path) return undefined;
	const { config } = await loadConfigFromFile({ path });
	return { path, config };
};

const removeFileIfPresent = (path: string): void => {
	try {
		unlinkSync(path);
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "ENOENT"
		) {
			return;
		}
		throw error;
	}
};

const failureMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export const CLAIM_LIST_FIELDS = [
	"project_id",
	"branch_id",
	"state",
	"project_expires_at",
	"origin",
] as const;

export const CLAIM_CREATE_FIELDS = [
	"project_id",
	"branch_id",
	"region_id",
	"state",
	"project_expires_at",
	"granted_capabilities",
	"denied_capabilities",
	"env_file",
] as const;

export const claimCreateFields = (
	denied: readonly unknown[],
): (typeof CLAIM_CREATE_FIELDS)[number][] =>
	CLAIM_CREATE_FIELDS.filter(
		(field) => field !== "denied_capabilities" || denied.length > 0,
	);

export const command = "claim";
export const aliases = ["claimable"];
export const describe = "Create and claim temporary Neon projects";

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 claim <sub-command> [options]")
		.option("claimable-host", {
			describe: "Claimable Neon service origin",
			type: "string",
			default:
				process.env.CLAIMABLE_NEON_HOST ?? DEFAULT_CLAIMABLE_ORIGIN,
			hidden: true,
		})
		.command(
			"create",
			"Create a temporary Neon project without an account",
			(y) =>
				y
					.option(
						"service",
						servicesOption({
							key: "service",
							allowed: CLAIM_SERVICES,
							describe:
								"Services to request for the claimable project",
							also: "Postgres is always included. Services unavailable before claim are recorded and reported.",
						}),
					)
					.option("region-id", {
						describe:
							"Region ID for the new project (e.g. aws-eu-central-1). Defaults to aws-us-east-2",
						type: "string",
					})
					.option("project-name", {
						describe:
							"Name for the new project. The project keeps it when claimed",
						type: "string",
					})
					.option("file", {
						describe:
							"Target dotenv file. Defaults to an existing .env, else an existing .env.local; with neither, .env in a Nuxt app and .env.local otherwise",
						type: "string",
					})
					.option("config", {
						describe:
							"Path to neon.ts for registration and the bundled env pull. Defaults to the neon.ts in the project directory (next to .neon, or cwd without one)",
						type: "string",
					})
					.option("env-pull", {
						describe:
							"Write the same Neon env vars `env pull` would",
						type: "boolean",
						default: true,
					})
					.strict()
					.check(noPassthrough("claim create")),
			async (args) => {
				const rawServices = servicesFlagValue(args.service);
				const services = rawServices
					? parseServices(rawServices, {
							allowed: CLAIM_SERVICES,
							flag: "--service",
							onDeprecated: (used, canonical) =>
								log.warning(
									deprecatedServiceMessage(used, canonical),
								),
						})
					: [];
				const policy = await loadCreatePolicy(
					typeof args.config === "string" ? args.config : undefined,
					typeof args.contextFile === "string"
						? args.contextFile
						: undefined,
				);
				const configuredServices = policy
					? declaredNeonServices(policy.config)
					: [];
				const dataApi = policy
					? claimableDataApiCreateBody(policy.config)
					: undefined;
				const realtime = policy
					? claimableRealtimeOptions(policy.config)
					: undefined;
				const originsPolicy = policy
					? realtimeOriginsPolicy(policy.config)
					: undefined;
				const { projectId } = await create({
					...(args as unknown as CreateProps),
					services: [
						...new Set([...services, ...configuredServices]),
					],
					...(policy ? { config: policy.path } : {}),
					...(dataApi ? { dataApi } : {}),
					...(realtime ? { realtime } : {}),
					...(originsPolicy ? { originsPolicy } : {}),
				});
				log.info(
					"To keep this project before it expires, run this to get the claim URL and sign in to Neon:\n%s",
					`${getCliName()} claim accept ${projectId}`,
				);
			},
		)
		.command(
			"status [project-id]",
			"Show a claimable project's lifecycle and claim status",
			(y) =>
				y
					.positional("project-id", {
						describe:
							"Project from `neon claim list`. Defaults to the project linked in this directory",
						type: "string",
					})
					.strict()
					.check(noPassthrough("claim status")),
			async (args) => await status(args as unknown as ClaimProps),
		)
		.command(
			"accept [project-id]",
			"Create a claim code and open the URL where a human signs in and takes the project",
			(y) =>
				y
					.positional("project-id", {
						describe:
							"Project from `neon claim list`. Defaults to the project linked in this directory",
						type: "string",
					})
					.option("open", {
						describe: "Open the verification URL in a browser",
						type: "boolean",
						default: true,
					})
					.strict()
					.check(noPassthrough("claim accept")),
			async (args) => await accept(args as unknown as AcceptProps),
		)
		.command(
			"list",
			"List claimable projects saved on this machine",
			(y) => y.strict().check(noPassthrough("claim list")),
			async (args) => list(args as unknown as ClaimProps),
		)
		.command(
			"delete [project-id]",
			"Permanently delete an unclaimed project, or drop a local record that can no longer reach the service",
			(y) =>
				y
					.positional("project-id", {
						describe:
							"Project from `neon claim list`. Defaults to the project linked in this directory",
						type: "string",
					})
					.option("yes", {
						alias: "y",
						describe: "Skip the confirmation prompt",
						type: "boolean",
						default: false,
					})
					.strict()
					.check(noPassthrough("claim delete")),
			async (args) => await deleteProject(args as unknown as DeleteProps),
		);

export const handler = (_args: yargs.Arguments) => {
	/* Yargs requires a handler for command groups. */
};

const rejectExplicitAccountCredential = (props: ClaimProps): void => {
	const inputs = credentialInputs();
	if (inputs.apiKeyFlag.trim() !== "" || props.profile?.trim()) {
		throw new Error(
			"Claimable Neon does not use a Neon account credential. Remove --api-key or --profile.",
		);
	}
};

const resolveTarget = (
	props: ClaimProps,
): {
	projectId: string;
	credentials: StoredClaimableCredentials;
	client: ClaimableClient;
	contextMatches: boolean;
} => {
	rejectExplicitAccountCredential(props);
	const requested = props.projectId?.trim();
	const context = readContextFile(props.contextFile);
	if (requested) {
		const credentials = readClaimableCredentials(
			props.configDir,
			requested,
		);
		if (credentials === null) {
			throw new Error(
				`The identity assertion for ${requested} is missing. The project cannot be managed from this machine; claim it through its existing verification URL or run \`neon link\` after it is claimed.`,
			);
		}
		return {
			projectId: requested,
			credentials,
			client: new ClaimableClient(credentials.origin),
			contextMatches: context.projectId === requested,
		};
	}
	const linked = readLinkedClaimableCredentials(props.configDir, context);
	if (linked === null) {
		throw new Error(
			"This directory is not linked to a claimable project. Pass a project id from `neon claim list`, or run `neon claim create` first.",
		);
	}
	return {
		projectId: linked.projectId,
		credentials: linked,
		client: new ClaimableClient(linked.origin),
		contextMatches: true,
	};
};

const requireLiveIdentity = (credentials: StoredClaimableCredentials): void => {
	if (assertionHasExpired(credentials)) {
		throw new Error(
			`The identity assertion for ${credentials.projectId} has expired. Run \`neon claim delete ${credentials.projectId} --yes\` to drop the local record.`,
		);
	}
};

const isUnusableIdentity = (error: unknown): error is ClaimableServiceError =>
	error instanceof ClaimableServiceError &&
	(error.code === "invalid_grant" ||
		error.code === "project_expired" ||
		error.code === "not_found");

const clearLocalRecord = (
	props: ClaimProps,
	projectId: string,
	contextMatches: boolean,
): void => {
	removeClaimableCredentials(props.configDir, projectId);
	if (contextMatches) {
		removeFileIfPresent(props.contextFile);
	}
};

export const create = async (
	props: CreateProps,
): Promise<{ projectId: string }> => {
	rejectExplicitAccountCredential(props);
	const existing = readContextFile(props.contextFile);
	if (existing.projectId || existing.orgId) {
		throw new Error(
			`${props.contextFile} already links this directory to a Neon project. Run \`neon claim create\` from an unlinked directory.`,
		);
	}
	const contextFileExisted = existsSync(props.contextFile);
	const cwd = props.cwd ?? process.cwd();
	const envFile = props.envPull
		? resolveEnvFilePath(
				{ cwd, contextFile: props.contextFile },
				props.file,
			)
		: undefined;
	const envFileExisted = envFile ? existsSync(envFile) : false;
	const previousEnv =
		envFileExisted && envFile ? readFileSync(envFile) : undefined;

	const client = new ClaimableClient(props.claimableHost);
	const registration = await client.register({
		capabilities: claimableCapabilities(props.services ?? []),
		source: "neon_cli",
		...(props.regionId !== undefined ? { regionId: props.regionId } : {}),
		...(props.projectName !== undefined
			? { projectName: props.projectName }
			: {}),
		...(props.dataApi ? { dataApi: props.dataApi } : {}),
		...(props.realtime ? { realtime: props.realtime } : {}),
	});
	const stored: StoredClaimableCredentials = {
		version: 1,
		origin: client.origin,
		registrationId: registration.registrationId,
		projectId: registration.project.id,
		branchId: registration.project.branchId,
		identityAssertion: registration.identityAssertion,
		expiresAt: registration.project.expiresAt,
		assertionExpires: registration.assertionExpires,
	};
	let localStateWritten = false;
	let contextWritten = false;
	let envWriteAttempted = false;
	let accessToken: string | undefined;
	try {
		// Save the assertion first so failed cleanup can still be retried.
		writeClaimableCredentials(props.configDir, stored);
		localStateWritten = true;
		applyContext(props.contextFile, {
			projectId: registration.project.id,
			branch: registration.project.branchId,
		});
		contextWritten = true;

		const token = await client.exchange(registration.identityAssertion);
		accessToken = token.accessToken;
		const apiHost = `${client.origin}/v1`;

		if (
			props.originsPolicy &&
			registration.capabilities.some(
				({ capability, granted }) =>
					capability === "realtime" && granted,
			)
		) {
			await apply(props.originsPolicy, {
				projectId: registration.project.id,
				branchId: registration.project.branchId,
				apiKey: token.accessToken,
				apiHost,
				updateExisting: true,
				...(props.runtimeApi ? { api: props.runtimeApi } : {}),
			});
		}

		if (envFile) {
			const apiClient =
				props.apiClient ??
				getApiClient({
					apiKey: token.accessToken,
					apiHost,
				});
			envWriteAttempted = true;
			const outcome = await pull({
				apiClient,
				apiKey: token.accessToken,
				apiHost,
				configDir: props.configDir,
				contextFile: props.contextFile,
				output: props.output,
				projectId: registration.project.id,
				branch: registration.project.branchId,
				cwd,
				file: envFile,
				...(props.config ? { config: props.config } : {}),
				...(props.runtimeApi ? { runtimeApi: props.runtimeApi } : {}),
			});
			if (outcome.status === "empty") {
				throw new Error(
					"No Neon env variables were pulled for this claimable project.",
				);
			}
		}

		const granted = registration.capabilities
			.filter((decision) => decision.granted)
			.map((decision) => cliServiceName(decision.capability));
		const denied = registration.capabilities
			.filter((decision) => !decision.granted)
			.map((decision) => ({
				capability: cliServiceName(decision.capability),
				reason: decision.reason,
				message: decision.message,
			}));
		writer(props).end(
			{
				project_id: registration.project.id,
				branch_id: registration.project.branchId,
				region_id: registration.project.regionId,
				state: "unclaimed",
				project_expires_at: registration.project.expiresAt,
				granted_capabilities: granted,
				denied_capabilities: denied,
				...(envFile ? { env_file: envFile } : {}),
			},
			{
				fields: claimCreateFields(denied),
				renderColumns: {
					denied_capabilities: (row) =>
						row.denied_capabilities
							.map(
								(decision) =>
									`${decision.capability}: ${decision.message}`,
							)
							.join(", "),
				},
			},
		);
		return { projectId: registration.project.id };
	} catch (error) {
		let remoteDeleted = false;
		try {
			const cleanupToken =
				accessToken ??
				(await client.exchange(registration.identityAssertion))
					.accessToken;
			await client.deleteProject(registration.project.id, cleanupToken);
			remoteDeleted = true;
		} catch (cleanupError) {
			log.error(
				"Claimable project %s could not be cleaned up after create failed: %s",
				registration.project.id,
				failureMessage(cleanupError),
			);
			if (localStateWritten && contextWritten) {
				log.error(
					"Retry cleanup with `neon claim delete --yes` from this directory.",
				);
			}
		}

		if (remoteDeleted) {
			try {
				if (localStateWritten) {
					removeClaimableCredentials(
						props.configDir,
						registration.project.id,
					);
				}
				if (contextWritten) {
					if (contextFileExisted) {
						applyContext(props.contextFile, existing);
					} else {
						removeFileIfPresent(props.contextFile);
					}
				}
				if (envWriteAttempted && envFile) {
					if (envFileExisted && previousEnv) {
						writeFileSync(envFile, previousEnv);
					} else {
						removeFileIfPresent(envFile);
					}
				}
			} catch (rollbackError) {
				log.error(
					"Project cleanup succeeded, but local rollback failed: %s",
					failureMessage(rollbackError),
				);
			}
		}
		throw error;
	}
};

const status = async (props: ClaimProps): Promise<void> => {
	const { projectId, credentials, client, contextMatches } =
		resolveTarget(props);
	if (assertionHasExpired(credentials)) {
		writer(props).end(
			{
				project_id: projectId,
				state: "expired",
				reconciled: false,
				project_expires_at: credentials.expiresAt,
			},
			{
				fields: [
					"project_id",
					"state",
					"reconciled",
					"project_expires_at",
				],
			},
		);
		return;
	}
	try {
		const token = await client.exchange(credentials.identityAssertion);
		let claimState = "unclaimed";
		let reconciled = false;
		let claimExpiresAt: string | undefined;
		try {
			const claim = await client.claimStatus(
				projectId,
				token.accessToken,
			);
			claimState = claim.state;
			reconciled = claim.reconciled;
			claimExpiresAt = claim.expiresAt;
		} catch (error) {
			if (
				!(error instanceof ClaimableServiceError) ||
				error.code !== "not_found"
			) {
				throw error;
			}
		}
		if (reconciled) {
			finishClaimedContext(props, projectId, contextMatches);
		}
		writer(props).end(
			{
				project_id: projectId,
				state: claimState,
				reconciled,
				project_expires_at: credentials.expiresAt,
				...(claimExpiresAt ? { claim_expires_at: claimExpiresAt } : {}),
			},
			{
				fields: [
					"project_id",
					"state",
					"reconciled",
					"project_expires_at",
					"claim_expires_at",
				],
			},
		);
	} catch (error) {
		if (
			error instanceof ClaimableServiceError &&
			error.code === "project_claimed"
		) {
			finishClaimedContext(props, projectId, contextMatches);
			writer(props).end(
				{
					project_id: projectId,
					state: "claimed",
					reconciled: true,
				},
				{ fields: ["project_id", "state", "reconciled"] },
			);
			return;
		}
		if (isUnusableIdentity(error)) {
			writer(props).end(
				{
					project_id: projectId,
					state: "expired",
					reconciled: false,
					project_expires_at: credentials.expiresAt,
				},
				{
					fields: [
						"project_id",
						"state",
						"reconciled",
						"project_expires_at",
					],
				},
			);
			return;
		}
		throw error;
	}
};

const accept = async (props: AcceptProps): Promise<void> => {
	const { projectId, credentials, client } = resolveTarget(props);
	requireLiveIdentity(credentials);
	const token = await client.exchange(credentials.identityAssertion);
	const claim = await client.createClaim(projectId, token.accessToken);

	writer(props).end(
		{
			project_id: projectId,
			user_code: claim.userCode,
			verification_url: claim.verificationUriComplete,
			expires_in_seconds: claim.expiresIn,
		},
		{
			fields: [
				"project_id",
				"user_code",
				"verification_url",
				"expires_in_seconds",
			],
		},
	);

	if (props.open && !isCi()) {
		open(claim.verificationUriComplete).catch(() => {
			log.info(
				"Could not open a browser. Open %s",
				claim.verificationUriComplete,
			);
		});
	} else if (props.open) {
		log.info(
			"Browser opening is disabled in CI. Open %s",
			claim.verificationUriComplete,
		);
	}
};

const list = (props: ClaimProps): void => {
	rejectExplicitAccountCredential(props);
	const projects = listClaimableCredentials(props.configDir).map((item) => {
		const projectMs = Date.parse(item.expiresAt);
		const projectExpired =
			Number.isFinite(projectMs) && projectMs <= Date.now();
		return {
			project_id: item.projectId,
			branch_id: item.branchId,
			state:
				assertionHasExpired(item) || projectExpired
					? "expired"
					: "unclaimed",
			project_expires_at: item.expiresAt,
			origin: item.origin,
		};
	});
	writer(props).end(projects, {
		fields: CLAIM_LIST_FIELDS,
		emptyMessage: "No Claimable Neon projects are saved on this machine.",
	});
};

const deleteProject = async (props: DeleteProps): Promise<void> => {
	const { projectId, credentials, client, contextMatches } =
		resolveTarget(props);
	if (!props.yes) {
		if (!canPrompt(props)) {
			throw new Error(
				"No interactive terminal. Deleting a claimable project requires confirmation; re-run interactively or pass --yes.",
			);
		}
		const { proceed } = await prompts({
			type: "confirm",
			name: "proceed",
			message: `Permanently delete ${projectId}?`,
			initial: false,
		});
		if (!proceed) {
			log.info("Claimable project was not deleted.");
			return;
		}
	}
	if (assertionHasExpired(credentials)) {
		clearLocalRecord(props, projectId, contextMatches);
		writer(props).end(
			{ project_id: projectId, state: "cleared" },
			{ fields: ["project_id", "state"] },
		);
		return;
	}
	try {
		const token = await client.exchange(credentials.identityAssertion);
		await client.deleteProject(projectId, token.accessToken);
	} catch (error) {
		if (!isUnusableIdentity(error)) {
			throw error;
		}
		clearLocalRecord(props, projectId, contextMatches);
		writer(props).end(
			{ project_id: projectId, state: "cleared" },
			{ fields: ["project_id", "state"] },
		);
		return;
	}
	clearLocalRecord(props, projectId, contextMatches);
	writer(props).end(
		{ project_id: projectId, state: "deleted" },
		{ fields: ["project_id", "state"] },
	);
};

const finishClaimedContext = (
	props: ClaimProps,
	projectId: string,
	contextMatches: boolean,
): void => {
	removeClaimableCredentials(props.configDir, projectId);
	if (contextMatches && existsSync(props.contextFile)) {
		const context = readContextFile(props.contextFile);
		applyContext(props.contextFile, {
			projectId: context.projectId,
			...(contextBranch(context)
				? { branch: contextBranch(context) }
				: {}),
		});
	}
	log.info(
		"Dropped the local identity assertion. The next command needs `neon login` or `neon link`.",
	);
};
