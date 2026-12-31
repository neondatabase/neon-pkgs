import type {
	DataApiSettings as ApiDataApiSettings,
	Realtime as ApiRealtime,
	RealtimeOptions as ApiRealtimeOptions,
	RealtimeSecret as ApiRealtimeSecret,
	Branch,
	BranchCreateRequest,
	BranchCreateRequestEndpointOptions,
	BranchUpdateRequest,
	DataApiCreateRequest,
	DataApiReponse,
	Database,
	DefaultEndpointSettings,
	Endpoint,
	EndpointUpdateRequest,
	NeonAuthEmailServerConfig,
	PgVersion,
	Project,
	ProjectCreateRequest,
	ProjectListItem,
	ProjectUpdateRequest,
	Role,
} from "@neon/sdk";
import { createNeonClient } from "@neon/sdk";
import {
	addBranchNeonAuthOauthProvider,
	addBranchNeonAuthTrustedDomain,
	deleteBranchNeonAuthOauthProvider,
	deleteBranchNeonAuthTrustedDomain,
	getNeonAuthPluginConfigs,
	getNeonAuthWebhookConfig,
	listBranchNeonAuthTrustedDomains,
	createProject as rawCreateProject,
	createProjectBranch as rawCreateProjectBranch,
	createProjectBranchDataApi as rawCreateProjectBranchDataApi,
	deleteProjectBranchDataApi as rawDeleteProjectBranchDataApi,
	disableProjectBranchRealtime as rawDisableProjectBranchRealtime,
	enableProjectBranchRealtime as rawEnableProjectBranchRealtime,
	getConnectionUri as rawGetConnectionUri,
	getNeonAuth as rawGetNeonAuth,
	getProject as rawGetProject,
	getProjectBranchDataApi as rawGetProjectBranchDataApi,
	getProjectBranchRealtime as rawGetProjectBranchRealtime,
	getProjectBranchRealtimeSecret as rawGetProjectBranchRealtimeSecret,
	listProjectBranchDatabases as rawListProjectBranchDatabases,
	listProjectBranches as rawListProjectBranches,
	listProjectBranchRoles as rawListProjectBranchRoles,
	listProjectEndpoints as rawListProjectEndpoints,
	listProjects as rawListProjects,
	updateProject as rawUpdateProject,
	updateProjectBranch as rawUpdateProjectBranch,
	updateProjectBranchDataApi as rawUpdateProjectBranchDataApi,
	updateProjectEndpoint as rawUpdateProjectEndpoint,
	updateBranchNeonAuthOauthProvider,
	updateNeonAuthAllowLocalhost,
	updateNeonAuthConfig,
	updateNeonAuthEmailAndPasswordConfig,
	updateNeonAuthEmailProvider,
	updateNeonAuthLogsExport,
	updateNeonAuthMagicLinkPlugin,
	updateNeonAuthOAuthProviderPlugin,
	updateNeonAuthOrganizationPlugin,
	updateNeonAuthPhoneNumberPlugin,
	updateNeonAuthWebhookConfig,
} from "@neon/sdk/raw";
import { z } from "zod";
import {
	authPluginsToSnapshot,
	emailAndPasswordPatch,
	magicLinkPatch,
	oauthProviderPatch,
	organizationPatch,
	phoneNumberPatch,
} from "./auth-mapping.js";
import {
	type AuthMutation,
	assertAuthCredentials,
	type NeonAuthSettingsSnapshot,
} from "./auth-settings.js";
import { formatSuspendTimeout, parseSuspendTimeout } from "./duration.js";
import { ErrorCode, PlatformError } from "./errors.js";
import type {
	ConfigureRealtimeInput,
	CreateBranchInput,
	CreateBucketInput,
	CreateCredentialInput,
	CreateProjectInput,
	CreateTriggerInput,
	DeployFunctionInput,
	EnableDataApiInput,
	GetConnectionUriInput,
	NeonApi,
	NeonAuthSnapshot,
	NeonBranchSnapshot,
	NeonBranchStorageSnapshot,
	NeonBucketSnapshot,
	NeonCredentialMeta,
	NeonCredentialReveal,
	NeonCredentialSecret,
	NeonCustomDomainSnapshot,
	NeonDataApiSnapshot,
	NeonDatabaseSnapshot,
	NeonEndpointSnapshot,
	NeonExtensionSnapshot,
	NeonFunctionDeploymentSnapshot,
	NeonFunctionSnapshot,
	NeonProjectSnapshot,
	NeonRealtimeSecret,
	NeonRealtimeSnapshot,
	NeonRoleSnapshot,
	NeonTriggerSnapshot,
	RemoteDataApiAuthProvider,
	UpdateBranchInput,
	UpdateTriggerInput,
} from "./neon-api.js";
import type {
	AuthConfig,
	BucketAccessLevel,
	ComputeSettings,
	DataApiSettings,
} from "./types.js";
import { wrapNeonError } from "./wrap-neon-error.js";

type SdkNeonClient = ReturnType<typeof createNeonClient<false>>;
type ApiClient = SdkNeonClient["client"];
const DEFAULT_NEON_API_BASE_URL = "https://console.neon.tech/api/v2";

/**
 * Unwrap a `@neon/sdk` raw `{ data, error, response }` result into the bare body, throwing
 * on a non-2xx response. The thrown shape (`{ response: { status, data } }`) deliberately
 * matches what the package's REST fallbacks already throw, so {@link wrapNeonError} and the
 * 423 {@link retryOnLocked} retry keep working unchanged across both transports.
 */
function unwrap<T>(result: {
	data?: T;
	error?: unknown;
	response?: Response;
}): T {
	const response = result.response;
	if (!response?.ok) {
		throw {
			response: {
				status: response?.status,
				data: result.error,
			},
		};
	}
	return result.data as T;
}

const neonAuthResponseSchema = z.object({
	name: z.string().optional(),
	auth_provider: z.string().optional(),
	auth_provider_project_id: z.string(),
	pub_client_key: z.string().optional(),
	secret_server_key: z.string().optional(),
	jwks_url: z.string(),
	base_url: z.string().optional(),
});

// ─── Data API mapping (camelCase neon.ts ↔ snake_case Neon API) ───────────────

/** Map our camelCase {@link DataApiSettings} onto the Neon API's snake_case `DataAPISettings`. */
function dataApiSettingsToApi(settings: DataApiSettings): ApiDataApiSettings {
	const out: ApiDataApiSettings = {};
	if (settings.dbAggregatesEnabled !== undefined)
		out.db_aggregates_enabled = settings.dbAggregatesEnabled;
	if (settings.dbAnonRole !== undefined)
		out.db_anon_role = settings.dbAnonRole;
	if (settings.dbExtraSearchPath !== undefined)
		out.db_extra_search_path = settings.dbExtraSearchPath;
	if (settings.dbMaxRows !== undefined) out.db_max_rows = settings.dbMaxRows;
	if (settings.dbSchemas !== undefined) out.db_schemas = settings.dbSchemas;
	if (settings.jwtRoleClaimKey !== undefined)
		out.jwt_role_claim_key = settings.jwtRoleClaimKey;
	if (settings.jwtCacheMaxLifetime !== undefined)
		out.jwt_cache_max_lifetime = settings.jwtCacheMaxLifetime;
	if (settings.openapiMode !== undefined)
		out.openapi_mode = settings.openapiMode;
	if (settings.serverCorsAllowedOrigins !== undefined)
		out.server_cors_allowed_origins = settings.serverCorsAllowedOrigins;
	if (settings.serverTimingEnabled !== undefined)
		out.server_timing_enabled = settings.serverTimingEnabled;
	return out;
}

/** Narrow the API's free-form `openapi_mode` string to our literal union (else drop it). */
function normalizeOpenapiMode(
	value: string,
): DataApiSettings["openapiMode"] | undefined {
	return value === "ignore-privileges" || value === "disabled"
		? value
		: undefined;
}

/** Map the Neon API's snake_case `DataAPISettings` back to our camelCase {@link DataApiSettings}. */
function dataApiSettingsFromApi(
	settings: ApiDataApiSettings | null | undefined,
): DataApiSettings | undefined {
	if (!settings) return undefined;
	const out: DataApiSettings = {};
	if (settings.db_aggregates_enabled !== undefined)
		out.dbAggregatesEnabled = settings.db_aggregates_enabled;
	if (settings.db_anon_role !== undefined)
		out.dbAnonRole = settings.db_anon_role;
	if (settings.db_extra_search_path !== undefined)
		out.dbExtraSearchPath = settings.db_extra_search_path;
	if (settings.db_max_rows !== undefined)
		out.dbMaxRows = settings.db_max_rows;
	if (settings.db_schemas !== undefined) out.dbSchemas = settings.db_schemas;
	if (settings.jwt_role_claim_key !== undefined)
		out.jwtRoleClaimKey = settings.jwt_role_claim_key;
	if (settings.jwt_cache_max_lifetime !== undefined)
		out.jwtCacheMaxLifetime = settings.jwt_cache_max_lifetime;
	if (settings.openapi_mode !== undefined) {
		const mode = normalizeOpenapiMode(settings.openapi_mode);
		if (mode !== undefined) out.openapiMode = mode;
	}
	if (settings.server_cors_allowed_origins !== undefined)
		out.serverCorsAllowedOrigins = settings.server_cors_allowed_origins;
	if (settings.server_timing_enabled !== undefined)
		out.serverTimingEnabled = settings.server_timing_enabled;
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Build the Neon API `DataAPICreateRequest` from our {@link EnableDataApiInput}. */
function dataApiCreateRequest(
	input: EnableDataApiInput | undefined,
): DataApiCreateRequest {
	const req: DataApiCreateRequest = {};
	if (!input) return req;
	if (input.authProvider !== undefined)
		req.auth_provider =
			input.authProvider === "neon" ? "neon_auth" : "external";
	if (input.jwksUrl !== undefined) req.jwks_url = input.jwksUrl;
	if (input.providerName !== undefined)
		req.provider_name = input.providerName;
	if (input.jwtAudience !== undefined) req.jwt_audience = input.jwtAudience;
	if (input.settings) {
		const settings = dataApiSettingsToApi(input.settings);
		if (Object.keys(settings).length > 0) req.settings = settings;
	}
	return req;
}

/**
 * The auth-provider fields of `DataAPIReponse`. Read off the raw response rather than the
 * generated type: the vendored spec predates them, and a response that lacks them is a
 * valid older Data API rather than an error.
 */
interface DataApiAuthFields {
	auth_provider?: unknown;
	jwks_url?: unknown;
	provider_name?: unknown;
	jwt_audience?: unknown;
}

const REMOTE_DATA_API_AUTH_PROVIDERS: ReadonlySet<string> = new Set([
	"neon_auth",
	"external",
	"none",
]);

/** Map a `DataAPIReponse` (GET) onto our {@link NeonDataApiSnapshot}. */
function dataApiSnapshotFromResponse(
	data: DataApiReponse,
): NeonDataApiSnapshot {
	const snapshot: NeonDataApiSnapshot = { url: data.url };
	if (data.status !== undefined) snapshot.status = data.status;
	const settings = dataApiSettingsFromApi(data.settings);
	if (settings) snapshot.settings = settings;
	const auth = data as DataApiAuthFields;
	if (
		typeof auth.auth_provider === "string" &&
		REMOTE_DATA_API_AUTH_PROVIDERS.has(auth.auth_provider)
	) {
		snapshot.authProvider = auth.auth_provider as RemoteDataApiAuthProvider;
	}
	if (typeof auth.jwks_url === "string") snapshot.jwksUrl = auth.jwks_url;
	if (typeof auth.provider_name === "string")
		snapshot.providerName = auth.provider_name;
	if (typeof auth.jwt_audience === "string")
		snapshot.jwtAudience = auth.jwt_audience;
	return snapshot;
}

function realtimeOptionsToApi(
	input: ConfigureRealtimeInput | undefined,
): ApiRealtimeOptions {
	return input?.allowedOrigins === undefined
		? {}
		: { allowed_origins: [...input.allowedOrigins] };
}

function realtimeSnapshotFromApi(data: ApiRealtime): NeonRealtimeSnapshot {
	return {
		enabled: data.enabled,
		pending: data.pending,
		...(data.invocation_url !== undefined
			? { invocationUrl: data.invocation_url }
			: {}),
		...(data.revision !== undefined ? { revision: data.revision } : {}),
		...(data.allowed_origins !== undefined
			? { allowedOrigins: [...data.allowed_origins] }
			: {}),
	};
}

function realtimeSecretFromApi(data: ApiRealtimeSecret): NeonRealtimeSecret {
	return { secret: data.secret, pending: data.pending };
}

// ─── Preview: buckets ──────────────────────────────────────────────────────

const bucketSchema = z.object({
	name: z.string(),
	access_level: z.string().optional(),
});
const bucketResponseSchema = z.object({ bucket: bucketSchema });
const bucketsListResponseSchema = z.object({ buckets: z.array(bucketSchema) });
const branchStorageSchema = z.object({
	enabled: z.boolean().optional(),
	s3_endpoint: z.string(),
	region: z.string(),
	force_path_style: z.boolean(),
});

// ─── Preview: functions ────────────────────────────────────────────────────

const functionDeploymentSchema = z.object({
	id: z.number(),
	status: z.string(),
	runtime: z.string().optional(),
	error: z.string().optional(),
	created_at: z.string().optional(),
});
const neonFunctionSchema = z.object({
	id: z.string(),
	slug: z.string(),
	name: z.string(),
	invocation_url: z.string(),
	current_deployment: functionDeploymentSchema.optional(),
	active_deployment: functionDeploymentSchema.optional(),
});
const functionsListResponseSchema = z.object({
	functions: z.array(neonFunctionSchema),
	pagination: z.object({ next: z.string().optional() }).optional(),
});
const functionGetResponseSchema = z.object({
	function: neonFunctionSchema,
});
const functionDeploymentResponseSchema = z.object({
	deployment: functionDeploymentSchema,
});

const scheduleTriggerSchema = z.object({
	type: z.literal("schedule"),
	trigger_id: z.string(),
	function_slug: z.string(),
	name: z.string(),
	function_path: z.string(),
	schedule: z.object({ cron: z.string() }),
	enabled: z.boolean(),
	inherited: z.boolean(),
	next_run_at: z.string().nullable(),
});
const storageObjectCreatedTriggerSchema = z.object({
	type: z.literal("storage_object_created"),
	trigger_id: z.string(),
	function_slug: z.string(),
	name: z.string(),
	function_path: z.string(),
	storage_object_created: z.object({
		bucket_name: z.string(),
		prefix: z.string().optional(),
	}),
	enabled: z.boolean(),
	inherited: z.boolean(),
});
const triggerApiSchema = z.discriminatedUnion("type", [
	scheduleTriggerSchema,
	storageObjectCreatedTriggerSchema,
]);
const triggerResponseSchema = z.object({ trigger: triggerApiSchema });
const triggersListResponseSchema = z.object({
	triggers: z.array(triggerApiSchema),
});

const customDomainApiSchema = z.object({
	domain: z.string(),
	entity_type: z.string(),
	entity_id: z.string(),
	cname_target: z.string(),
});
const customDomainsListResponseSchema = z.object({
	custom_domains: z.array(customDomainApiSchema),
	pagination: z.object({ next: z.string().optional() }).optional(),
});
const CUSTOM_DOMAINS_LIST_LIMIT = 100;

// ─── Preview: branch-scoped credentials ─────────────────────────────────────

const credentialScopeSchema = z.enum([
	"storage:read",
	"storage:write",
	"ai_gateway:invoke",
	"functions:invoke",
]);
const createCredentialResponseSchema = z.object({
	token_id: z.string(),
	token_id_short: z.string(),
	name: z.string().optional(),
	api_token: z.string(),
	s3_secret_access_key: z.string(),
	scopes: z.array(credentialScopeSchema),
	branch_id: z.string(),
	created_at: z.string(),
	expires_at: z.string().optional(),
});
const credentialMetaSchema = z.object({
	token_id: z.string(),
	token_id_short: z.string(),
	name: z.string().optional(),
	scopes: z.array(credentialScopeSchema),
	principal_type: z.enum(["user", "function"]),
	function_id: z.string().optional(),
	branch_id: z.string().optional(),
	created_at: z.string(),
	last_used_at: z.string().optional(),
	revoked_at: z.string().optional(),
	expires_at: z.string().optional(),
});
const listCredentialsResponseSchema = z.object({
	credentials: z.array(credentialMetaSchema),
});
const revealCredentialResponseSchema = z.object({
	token_id: z.string(),
	api_token: z.string(),
	s3_secret_access_key: z.string(),
});

interface CreateNeonAuthRestInput {
	auth_provider: "better_auth";
	database_name?: string;
}

interface RestConfig {
	apiKey: string;
	baseUrl: string;
}

/**
 * Adapt `@neon/sdk` (raw layer) to the narrow {@link NeonApi} façade used by the rest of
 * this package. Constructs are restricted to whole-object read/write of just the fields we
 * model in {@link Config}; anything else stays untouched on the remote.
 */
export function createRealNeonApi(options: {
	apiKey: string;
	baseUrl?: string;
	/**
	 * Tuning knob for the built-in 423 retry. Defaults: ~30s of total wait spread across
	 * 12 attempts with exponential backoff capped at 5s. Lowering this is mostly useful in
	 * tests; raising it is rarely needed because Neon operations are usually sub-second.
	 */
	retryOnLocked?: {
		maxAttempts?: number;
		initialDelayMs?: number;
		maxDelayMs?: number;
	};
}): NeonApi {
	if (!options.apiKey || options.apiKey.trim() === "") {
		throw new PlatformError(
			ErrorCode.MissingApiKey,
			[
				"createRealNeonApi requires a non-empty `apiKey`.",
				"Generate one at https://console.neon.tech/app/settings/api-keys and pass it as { apiKey: process.env.NEON_API_KEY }.",
			].join(" "),
		);
	}

	// The SDK runs its own retries by default; this adapter does its own 423-aware
	// `retryOnLocked`, so disable the SDK's to avoid compounding backoff.
	const neon = createNeonClient({
		apiKey: options.apiKey,
		retries: 0,
		throwOnError: false,
		...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
	});

	return new RealNeonApi(
		neon,
		{
			maxAttempts: options.retryOnLocked?.maxAttempts ?? 12,
			initialDelayMs: options.retryOnLocked?.initialDelayMs ?? 250,
			maxDelayMs: options.retryOnLocked?.maxDelayMs ?? 5_000,
		},
		{
			apiKey: options.apiKey,
			baseUrl: options.baseUrl ?? DEFAULT_NEON_API_BASE_URL,
		},
	);
}

interface RetryConfig {
	maxAttempts: number;
	initialDelayMs: number;
	maxDelayMs: number;
}

/**
 * Retry a function whenever it throws an HTTP 423 (Locked) — Neon's signal that a prior
 * mutation on the same resource is still in flight. Uses exponential backoff capped at
 * `maxDelayMs`. Any other error (and the last attempt) propagates.
 *
 * Exported only for tests; production callers go through the wrapped {@link NeonApi}.
 */
export async function retryOnLocked<T>(
	fn: () => Promise<T>,
	config: RetryConfig,
): Promise<T> {
	let delay = config.initialDelayMs;
	let lastError: unknown;
	for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
		try {
			return await fn();
		} catch (err) {
			lastError = err;
			const status = readHttpStatusFromError(err);
			if (status !== 423 || attempt === config.maxAttempts) throw err;
			await sleep(delay);
			delay = Math.min(delay * 2, config.maxDelayMs);
		}
	}
	throw lastError;
}

function readHttpStatusFromError(err: unknown): number | undefined {
	if (err === null || typeof err !== "object") return undefined;
	const response = (err as { response?: unknown }).response;
	if (response === null || typeof response !== "object") return undefined;
	const status = (response as { status?: unknown }).status;
	return typeof status === "number" ? status : undefined;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function collectCursorPages<T>(
	fetchPage: (
		cursor: string | undefined,
	) => Promise<{ items: T[]; next?: string }>,
): Promise<T[]> {
	const items: T[] = [];
	let cursor: string | undefined;
	for (;;) {
		const page = await fetchPage(cursor);
		items.push(...page.items);
		if (!page.next || page.next === cursor) break;
		cursor = page.next;
	}
	return items;
}

const extensionRowsSchema = z.object({
	rows: z.array(
		z.object({
			name: z.string(),
			installed_version: z.string().nullable(),
		}),
	),
});

const transactionResultsSchema = z.object({ results: z.array(z.unknown()) });

const postgresErrorSchema = z.object({
	message: z.string(),
	code: z.string().optional(),
	detail: z.string().nullable().optional(),
	hint: z.string().nullable().optional(),
});

type SqlQuery = { query: string; params: string[] };

/** Covers waking a suspended compute, which the SQL endpoint does before running the query. */
const SQL_TIMEOUT_MS = 60_000;

/**
 * POST to Neon's HTTP SQL endpoint, the protocol `@neondatabase/serverless` uses: the compute
 * host with its first label replaced by `api`, and the connection string in a header. A body
 * with `queries` runs them as one transaction. Not retried: a replayed DDL batch can run twice.
 * Redirects are refused because the header carries a password.
 */
async function runDatabaseSql(
	op: string,
	connectionString: string,
	body: SqlQuery | { queries: SqlQuery[] },
): Promise<unknown> {
	const host = new URL(connectionString).hostname.replace(/^[^.]+\./, "api.");
	const transaction = "queries" in body;
	let res: Response;
	try {
		res = await fetch(`https://${host}/sql`, {
			method: "POST",
			headers: {
				"Neon-Connection-String": connectionString,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(SQL_TIMEOUT_MS),
		});
	} catch (err) {
		throw new PlatformError(
			ErrorCode.NetworkError,
			`${op} failed: no response from the Neon SQL endpoint at ${host} (${err instanceof Error ? err.message : String(err)}).${transaction ? " The statements may or may not have run; plan again to see the current state." : ""}`,
			{ cause: err, details: { op, host } },
		);
	}
	const data = await readJsonBody(res);
	if (res.ok) return data;
	const pg = postgresErrorSchema.safeParse(data);
	if (res.status === 400 && pg.success) {
		const extra = [
			pg.data.detail ? ` Detail: ${sentence(pg.data.detail)}` : "",
			pg.data.hint ? ` Hint: ${sentence(pg.data.hint)}` : "",
		].join("");
		throw new PlatformError(
			ErrorCode.ServerError,
			`${op} failed. Postgres said: "${pg.data.message}".${extra}${transaction ? " Postgres rolled back the transaction, so nothing changed." : ""}`,
			{ details: { op, status: res.status, sqlState: pg.data.code } },
		);
	}
	throw new PlatformError(
		ErrorCode.ServerError,
		`${op} failed: the Neon SQL endpoint returned HTTP ${res.status}.${pg.success ? ` The SQL endpoint said: "${pg.data.message}".` : ""}`,
		{ details: { op, status: res.status } },
	);
}

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Extension names are SQL identifiers; refuse anything that would need escaping. */
function extensionIdentifier(name: string): string {
	if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			`Invalid Postgres extension name ${JSON.stringify(name)}: expected lowercase letters, digits, and underscores.`,
		);
	}
	return name;
}

function quoteIdentifier(identifier: string): string {
	return `"${identifier}"`;
}

/** A `text[]` literal for names already checked by {@link extensionIdentifier}. */
function postgresTextArray(values: string[]): string {
	return `{${values.join(",")}}`;
}

class RealNeonApi implements NeonApi {
	private readonly client: ApiClient;
	/** Of each project that was read, so that an error can name it without another request. */
	private readonly regions = new Map<string, string>();

	constructor(
		private readonly neon: SdkNeonClient,
		private readonly retryConfig: RetryConfig,
		private readonly restConfig: RestConfig,
	) {
		this.client = neon.client;
	}

	private retry<T>(fn: () => Promise<T>): Promise<T> {
		return retryOnLocked(fn, this.retryConfig);
	}

	private async call<T>(
		op: string,
		fn: () => Promise<T>,
		options: { projectId?: string; mutating?: boolean } = {},
	): Promise<T> {
		try {
			return options.mutating ? await this.retry(fn) : await fn();
		} catch (err) {
			const { projectId } = options;
			const regionId = projectId && this.regions.get(projectId);
			throw wrapNeonError(err, {
				op,
				...(projectId ? { projectId } : {}),
				...(regionId ? { regionId } : {}),
			});
		}
	}

	async listProjects(filter: {
		orgId?: string;
	}): Promise<NeonProjectSnapshot[]> {
		return this.call(
			filter.orgId ? `listProjects(org=${filter.orgId})` : "listProjects",
			async () => {
				const projects: ProjectListItem[] = [];
				let cursor: string | undefined;
				while (true) {
					const body = unwrap(
						await rawListProjects({
							client: this.client,
							query: {
								...(filter.orgId
									? { org_id: filter.orgId }
									: {}),
								...(cursor ? { cursor } : {}),
								limit: 100,
							},
						}),
					);
					projects.push(...body.projects);
					const next = (body as { pagination?: { next?: string } })
						.pagination?.next;
					if (!next || next === cursor) break;
					cursor = next;
				}
				return projects.map(projectToSnapshot);
			},
		);
	}

	async getProject(projectId: string): Promise<NeonProjectSnapshot> {
		return this.call(
			`getProject(${projectId})`,
			async () => {
				const body = unwrap(
					await rawGetProject({
						client: this.client,
						path: { project_id: projectId },
					}),
				);
				this.regions.set(projectId, body.project.region_id);
				return projectToSnapshot(body.project);
			},
			{ projectId },
		);
	}

	async createProject(
		input: CreateProjectInput,
	): Promise<NeonProjectSnapshot> {
		const body: ProjectCreateRequest = {
			project: {
				name: input.name,
				region_id: input.regionId,
				...(input.pgVersion !== undefined
					? { pg_version: input.pgVersion as PgVersion }
					: {}),
				...(input.orgId ? { org_id: input.orgId } : {}),
				...(input.defaultEndpointSettings
					? {
							default_endpoint_settings:
								computeSettingsToDefaults(
									input.defaultEndpointSettings,
								),
						}
					: {}),
				...(input.defaultBranchName
					? { branch: { name: input.defaultBranchName } }
					: {}),
			},
		};
		return this.call(
			`createProject(${input.name})`,
			async () => {
				const data = unwrap(
					await rawCreateProject({ client: this.client, body }),
				);
				return projectToSnapshot(data.project);
			},
			{ mutating: true },
		);
	}

	async updateProject(
		projectId: string,
		input: { name?: string; defaultEndpointSettings?: ComputeSettings },
	): Promise<NeonProjectSnapshot> {
		const body: ProjectUpdateRequest = {
			project: {
				...(input.name !== undefined ? { name: input.name } : {}),
				...(input.defaultEndpointSettings
					? {
							default_endpoint_settings:
								computeSettingsToDefaults(
									input.defaultEndpointSettings,
								),
						}
					: {}),
			},
		};
		return this.call(
			`updateProject(${projectId})`,
			async () => {
				const data = unwrap(
					await rawUpdateProject({
						client: this.client,
						path: { project_id: projectId },
						body,
					}),
				);
				return projectToSnapshot(data.project);
			},
			{ projectId, mutating: true },
		);
	}

	async listBranches(projectId: string): Promise<NeonBranchSnapshot[]> {
		return this.call(
			`listBranches(${projectId})`,
			async () => {
				const branches: Branch[] = [];
				let cursor: string | undefined;
				while (true) {
					const body = unwrap(
						await rawListProjectBranches({
							client: this.client,
							path: { project_id: projectId },
							query: {
								limit: 100,
								...(cursor ? { cursor } : {}),
							},
						}),
					);
					branches.push(...(body.branches as Branch[]));
					const next = (body as { pagination?: { next?: string } })
						.pagination?.next;
					if (!next || next === cursor) break;
					cursor = next;
				}
				return branches.map(branchToSnapshot);
			},
			{ projectId },
		);
	}

	async createBranch(
		projectId: string,
		input: CreateBranchInput,
	): Promise<{
		branch: NeonBranchSnapshot;
		endpoints: NeonEndpointSnapshot[];
	}> {
		const endpointOptions: BranchCreateRequestEndpointOptions | undefined =
			input.computeSettings
				? {
						type: "read_write",
						...computeSettingsToEndpointOptions(
							input.computeSettings,
						),
					}
				: { type: "read_write" };

		const body: BranchCreateRequest = {
			branch: {
				name: input.name,
				...(input.parentId ? { parent_id: input.parentId } : {}),
				...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
				...(input.protected !== undefined
					? { protected: input.protected }
					: {}),
			},
			endpoints: [endpointOptions],
		};
		const op = `createBranch(${projectId}/${input.name})`;
		const created = await this.call(
			op,
			async () => {
				const data = unwrap(
					await rawCreateProjectBranch({
						client: this.client,
						path: { project_id: projectId },
						body,
					}),
				);
				return {
					branch: branchToSnapshot(data.branch),
					endpoints: (data.endpoints ?? []).map(endpointToSnapshot),
					operations: data.operations ?? [],
				};
			},
			{ projectId, mutating: true },
		);
		// Child branch resources (such as cloned Object Storage buckets) can return
		// empty until the create_branch operation finishes.
		const createOps = created.operations.filter(
			(operation) => operation.action === "create_branch",
		);
		if (createOps.length > 0) {
			const waited = await this.neon.operations.waitFor(
				{ operations: createOps },
				{ pollIntervalMs: 250, timeoutMs: 60_000 },
			);
			if (waited.error) {
				throw wrapNeonError(waited.error, { op, projectId });
			}
		}
		return {
			branch: created.branch,
			endpoints: created.endpoints,
		};
	}

	async updateBranch(
		projectId: string,
		branchId: string,
		input: UpdateBranchInput,
	): Promise<NeonBranchSnapshot> {
		const branch: BranchUpdateRequest["branch"] = {};
		if (input.name !== undefined) branch.name = input.name;
		if (input.expiresAt !== undefined) branch.expires_at = input.expiresAt;
		if (input.protected !== undefined) branch.protected = input.protected;
		return this.call(
			`updateBranch(${projectId}/${branchId})`,
			async () => {
				const data = unwrap(
					await rawUpdateProjectBranch({
						client: this.client,
						path: { project_id: projectId, branch_id: branchId },
						body: { branch },
					}),
				);
				return branchToSnapshot(data.branch);
			},
			{ projectId, mutating: true },
		);
	}

	async listEndpoints(projectId: string): Promise<NeonEndpointSnapshot[]> {
		return this.call(
			`listEndpoints(${projectId})`,
			async () => {
				const data = unwrap(
					await rawListProjectEndpoints({
						client: this.client,
						path: { project_id: projectId },
					}),
				);
				return (data.endpoints as Endpoint[]).map(endpointToSnapshot);
			},
			{ projectId },
		);
	}

	async updateEndpoint(
		projectId: string,
		endpointId: string,
		settings: ComputeSettings,
	): Promise<NeonEndpointSnapshot> {
		const endpoint: EndpointUpdateRequest["endpoint"] =
			computeSettingsToEndpointOptions(settings);
		return this.call(
			`updateEndpoint(${projectId}/${endpointId})`,
			async () => {
				const data = unwrap(
					await rawUpdateProjectEndpoint({
						client: this.client,
						path: {
							project_id: projectId,
							endpoint_id: endpointId,
						},
						body: { endpoint },
					}),
				);
				return endpointToSnapshot(data.endpoint);
			},
			{ projectId, mutating: true },
		);
	}

	async listBranchRoles(
		projectId: string,
		branchId: string,
	): Promise<NeonRoleSnapshot[]> {
		return this.call(
			`listBranchRoles(${projectId}/${branchId})`,
			async () => {
				const data = unwrap(
					await rawListProjectBranchRoles({
						client: this.client,
						path: { project_id: projectId, branch_id: branchId },
					}),
				);
				return (data.roles as Role[]).map(roleToSnapshot);
			},
			{ projectId },
		);
	}

	async listBranchDatabases(
		projectId: string,
		branchId: string,
	): Promise<NeonDatabaseSnapshot[]> {
		return this.call(
			`listBranchDatabases(${projectId}/${branchId})`,
			async () => {
				const data = unwrap(
					await rawListProjectBranchDatabases({
						client: this.client,
						path: { project_id: projectId, branch_id: branchId },
					}),
				);
				return (data.databases as Database[]).map(databaseToSnapshot);
			},
			{ projectId },
		);
	}

	async getConnectionUri(
		projectId: string,
		input: GetConnectionUriInput,
	): Promise<{ uri: string }> {
		// Database and role names stay out of the label: error messages carry it into CLI telemetry.
		const op = `getConnectionUri(${projectId}/${input.branchId ?? "default branch"}${input.pooled ? " pooled" : ""})`;
		// Always send `pooled` explicitly. The Neon API has switched its default
		// to returning the pooled URI when the parameter is omitted, so we have
		// to be explicit to get the direct URI back.
		const pooled = input.pooled === true;
		return this.call(
			op,
			async () => {
				const data = unwrap(
					await rawGetConnectionUri({
						client: this.client,
						path: { project_id: projectId },
						query: {
							database_name: input.databaseName,
							role_name: input.roleName,
							...(input.branchId
								? { branch_id: input.branchId }
								: {}),
							...(input.endpointId
								? { endpoint_id: input.endpointId }
								: {}),
							pooled,
						},
					}),
				);
				return { uri: data.uri };
			},
			{ projectId },
		);
	}

	async getNeonAuth(
		projectId: string,
		branchId: string,
	): Promise<NeonAuthSnapshot | null> {
		// `GET /projects/:pid/branches/:bid/auth` returns 404 when no integration exists.
		// Surface that as `null` so callers can branch cleanly instead of try/catch.
		try {
			return await this.call(
				`getNeonAuth(${projectId}/${branchId})`,
				async () => {
					const data = unwrap(
						await rawGetNeonAuth({
							client: this.client,
							path: {
								project_id: projectId,
								branch_id: branchId,
							},
						}),
					);
					return neonAuthResponseToSnapshot(
						neonAuthResponseSchema.parse(data),
					);
				},
				{ projectId },
			);
		} catch (err) {
			if (err instanceof PlatformError && err.code === ErrorCode.NotFound)
				return null;
			throw err;
		}
	}

	async enableNeonAuth(
		projectId: string,
		branchId: string,
		input: { databaseName?: string; requireCreate?: boolean } = {},
	): Promise<NeonAuthSnapshot> {
		// Idempotent: if an integration already exists on the branch, the POST returns 409
		// (`Conflict`). We swallow that and re-fetch the existing snapshot so callers can
		// rely on `enableNeonAuth` to be safe to invoke from any push, including no-ops.
		// A 409 with no integration to re-fetch is a failed provisioning and is thrown.
		try {
			return await this.call(
				`enableNeonAuth(${projectId}/${branchId})`,
				async () => {
					// The generated `createNeonAuth` doesn't narrow this branch
					// endpoint to `better_auth`, so post the REST body directly.
					const data = await this.postJson(
						`/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/auth`,
						createNeonAuthRestInput(input),
					);
					const parsed = neonAuthResponseSchema.parse(data);
					return neonAuthResponseToSnapshot(parsed);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			if (
				err instanceof PlatformError &&
				err.code === ErrorCode.Conflict
			) {
				const existing = await this.getNeonAuth(projectId, branchId);
				if (existing && input.requireCreate) {
					throw new PlatformError(
						ErrorCode.Conflict,
						`Neon Auth is already enabled on ${branchId}. Run \`neon config plan\` again to review the existing settings.`,
					);
				}
				if (existing) return existing;
				throw neonAuthProvisioningConflict(err, projectId, branchId);
			}
			throw err;
		}
	}

	async getNeonAuthSettings(
		projectId: string,
		branchId: string,
		desired?: AuthConfig,
		knownAppName?: string,
	): Promise<NeonAuthSettingsSnapshot> {
		const options = {
			client: this.client,
			path: { project_id: projectId, branch_id: branchId },
		};
		return this.call(
			`getNeonAuthSettings(${projectId}/${branchId})`,
			async () => {
				const readName =
					desired === undefined || desired.appName !== undefined;
				const readPlugins =
					!desired ||
					desired.allowLocalhost !== undefined ||
					desired.logsExport !== undefined ||
					desired.emailAndPassword ||
					desired.emailVerification ||
					desired.socialProviders ||
					desired.emailProvider ||
					desired.plugins;
				const [plugins, domains, webhooks, integration] =
					await Promise.all([
						readPlugins
							? getNeonAuthPluginConfigs(options)
							: undefined,
						desired === undefined ||
						desired.trustedOrigins !== undefined
							? listBranchNeonAuthTrustedDomains(options)
							: undefined,
						desired === undefined || desired.webhooks !== undefined
							? getNeonAuthWebhookConfig(options)
							: undefined,
						readName && knownAppName === undefined
							? rawGetNeonAuth(options)
							: undefined,
					]);
				const result: NeonAuthSettingsSnapshot = plugins
					? authPluginsToSnapshot(unwrap(plugins), desired)
					: {};
				if (readName)
					result.appName = integration
						? unwrap(integration).name
						: knownAppName;
				if (domains)
					result.trustedOrigins = unwrap(domains).domains.map(
						(item) => item.domain,
					);
				if (webhooks) {
					const config = unwrap(webhooks);
					result.webhooks = {
						enabled: config.enabled,
						url: config.webhook_url,
						events: config.enabled_events,
						timeoutSeconds: config.timeout_seconds,
					};
				}
				return result;
			},
			{ projectId },
		);
	}

	async updateNeonAuthSettings(
		projectId: string,
		branchId: string,
		mutation: AuthMutation,
		desired: AuthConfig,
		current?: NeonAuthSettingsSnapshot,
	): Promise<void> {
		if (
			mutation.resource === "emailProvider" ||
			mutation.resource === "socialProviders"
		) {
			assertAuthCredentials(desired);
		}
		const path = { project_id: projectId, branch_id: branchId };
		const options = { client: this.client, path };
		const write = async () => {
			switch (mutation.resource) {
				case "appName":
					return updateNeonAuthConfig({
						...options,
						body: { name: mutation.appName },
					});
				case "allowLocalhost":
					return updateNeonAuthAllowLocalhost({
						...options,
						body: { allow_localhost: mutation.enabled },
					});
				case "logsExport":
					return updateNeonAuthLogsExport({
						...options,
						body: { enabled: mutation.enabled },
					});
				case "emailAndPassword":
					return updateNeonAuthEmailAndPasswordConfig({
						...options,
						body: emailAndPasswordPatch(mutation.body),
					});
				case "magicLink":
					return updateNeonAuthMagicLinkPlugin({
						...options,
						body: magicLinkPatch(mutation.body),
					});
				case "phoneNumber":
					return updateNeonAuthPhoneNumberPlugin({
						...options,
						body: phoneNumberPatch(mutation.body),
					});
				case "organization":
					return updateNeonAuthOrganizationPlugin({
						...options,
						body: organizationPatch(mutation.body),
					});
				case "oauthProvider":
					return updateNeonAuthOAuthProviderPlugin({
						...options,
						body: oauthProviderPatch(mutation.body),
					});
				case "webhooks":
					return updateNeonAuthWebhookConfig({
						...options,
						body: {
							enabled: mutation.body.enabled,
							enabled_events: mutation.body.events?.slice(),
							timeout_seconds: mutation.body.timeoutSeconds,
							webhook_url: desired.webhooks
								? desired.webhooks.url
								: current?.webhooks?.url,
						},
					});
				case "trustedOrigins":
					return mutation.action === "add"
						? addBranchNeonAuthTrustedDomain({
								...options,
								body: {
									auth_provider: "better_auth",
									domain: mutation.origin,
								},
							})
						: deleteBranchNeonAuthTrustedDomain({
								...options,
								body: {
									auth_provider: "better_auth",
									domains: [{ domain: mutation.origin }],
								},
							});
				case "socialProviders": {
					const { id } = mutation;
					const providerPath = { ...path, oauth_provider_id: id };
					if (mutation.action === "remove")
						return deleteBranchNeonAuthOauthProvider({
							...options,
							path: providerPath,
						});
					const entry = desired.socialProviders?.[id];
					const body =
						typeof entry === "object" && "clientSecret" in entry
							? {
									client_id: mutation.body?.clientId,
									microsoft_tenant_id:
										mutation.body?.tenantId,
									apple_team_id: mutation.body?.teamId,
									apple_key_id:
										"keyId" in entry
											? entry.keyId
											: undefined,
									client_secret: entry.clientSecret,
								}
							: {};
					return mutation.action === "add"
						? addBranchNeonAuthOauthProvider({
								...options,
								body: { id, ...body },
							})
						: updateBranchNeonAuthOauthProvider({
								...options,
								path: providerPath,
								body,
							});
				}
				case "emailProvider": {
					const smtp = desired.emailProvider;
					const body: NeonAuthEmailServerConfig =
						mutation.body.type === "shared"
							? { type: "shared" }
							: {
									type: "standard",
									port: mutation.body.port,
									sender_email: mutation.body.senderEmail,
									sender_name: mutation.body.senderName,
								};
					if (body.type === "standard" && typeof smtp === "object") {
						for (const field of mutation.fields)
							body[field] = smtp[field];
					}
					return updateNeonAuthEmailProvider({ ...options, body });
				}
			}
		};
		const op = `updateNeonAuthSettings(${mutation.resource})`;
		try {
			await this.call(
				op,
				async () => {
					unwrap<unknown>(await write());
				},
				{ projectId, mutating: true },
			);
		} catch (error) {
			// A validation error can echo the request body, including inside its cause.
			const fields: string[] = [];
			if (mutation.resource === "webhooks") fields.push("url");
			if (mutation.resource === "emailProvider")
				fields.push(...mutation.fields);
			if (
				mutation.resource === "socialProviders" &&
				mutation.action !== "remove" &&
				typeof desired.socialProviders?.[mutation.id] === "object"
			) {
				fields.push(`${mutation.id}.clientSecret`);
			}
			if (fields.length === 0) throw error;
			const status =
				error instanceof PlatformError
					? error.details.status
					: undefined;
			throw new PlatformError(
				error instanceof PlatformError
					? error.code
					: ErrorCode.ServerError,
				`${op} failed${status ? ` (HTTP ${status})` : ""}. Check ${fields.map((field) => `auth.${mutation.resource}.${field} (secret)`).join(", ")}.`,
				{ details: { status } },
			);
		}
	}

	private async postJson(path: string, body: unknown): Promise<unknown> {
		return this.request("POST", path, {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	private async patchJson(path: string, body: unknown): Promise<unknown> {
		return this.request("PATCH", path, {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	private async getJson(
		path: string,
		query?: Record<string, string | number | undefined>,
	): Promise<unknown> {
		return this.request("GET", withQuery(path, query));
	}

	private async deleteJson(path: string): Promise<unknown> {
		return this.request("DELETE", path);
	}

	/**
	 * Upload a built function bundle via `multipart/form-data` to the deploy endpoint
	 * (`POST .../functions/{slug}/deployments`). Body shape lives in the pure
	 * {@link buildFunctionDeployForm} helper so it can be unit-tested against the spec.
	 */
	private async postMultipart(
		path: string,
		input: DeployFunctionInput,
	): Promise<unknown> {
		return this.request("POST", path, {
			body: buildFunctionDeployForm(input),
		});
	}

	private async request(
		method: "GET" | "POST" | "PATCH" | "DELETE",
		path: string,
		init: { headers?: Record<string, string>; body?: BodyInit } = {},
	): Promise<unknown> {
		const url = `${this.restConfig.baseUrl.replace(/\/+$/, "")}${path}`;
		const res = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${this.restConfig.apiKey}`,
				...(init.headers ?? {}),
			},
			...(init.body !== undefined ? { body: init.body } : {}),
		});
		const data = await readJsonBody(res);
		if (!res.ok) {
			throw {
				response: {
					status: res.status,
					data,
				},
			};
		}
		return data;
	}

	async getNeonDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<NeonDataApiSnapshot | null> {
		// Same shape as getNeonAuth — 404 means "no integration on this branch/db", which
		// we translate to `null` for the caller.
		try {
			return await this.call(
				`getNeonDataApi(${projectId}/${branchId}/${databaseName})`,
				async () =>
					dataApiSnapshotFromResponse(
						unwrap(
							await rawGetProjectBranchDataApi({
								client: this.client,
								path: {
									project_id: projectId,
									branch_id: branchId,
									database_name: databaseName,
								},
							}),
						),
					),
				{ projectId },
			);
		} catch (err) {
			if (err instanceof PlatformError && err.code === ErrorCode.NotFound)
				return null;
			throw err;
		}
	}

	async enableProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		input?: EnableDataApiInput,
	): Promise<NeonDataApiSnapshot> {
		// Idempotent in the same shape as `enableNeonAuth`: if an integration already
		// exists, the POST returns 409 and we re-fetch the existing snapshot.
		try {
			return await this.call(
				`enableProjectBranchDataApi(${projectId}/${branchId}/${databaseName})`,
				async () => {
					const data = unwrap(
						await rawCreateProjectBranchDataApi({
							client: this.client,
							path: {
								project_id: projectId,
								branch_id: branchId,
								database_name: databaseName,
							},
							body: dataApiCreateRequest(input),
						}),
					);
					// The create response only carries `url`; settings/status come from a
					// follow-up GET, which we leave to the caller when it needs them.
					return { url: data.url };
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			if (
				err instanceof PlatformError &&
				err.code === ErrorCode.Conflict
			) {
				const existing = await this.getNeonDataApi(
					projectId,
					branchId,
					databaseName,
				);
				if (existing && input?.requireCreate) {
					throw new PlatformError(
						ErrorCode.Conflict,
						`The Data API is already enabled on ${branchId}. Run \`neon config plan\` again to review the existing Auth settings.`,
					);
				}
				if (existing) return existing;
			}
			throw err;
		}
	}

	async updateProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		settings: DataApiSettings,
	): Promise<NeonDataApiSnapshot> {
		return await this.call(
			`updateProjectBranchDataApi(${projectId}/${branchId}/${databaseName})`,
			async () => {
				unwrap(
					await rawUpdateProjectBranchDataApi({
						client: this.client,
						path: {
							project_id: projectId,
							branch_id: branchId,
							database_name: databaseName,
						},
						body: { settings: dataApiSettingsToApi(settings) },
					}),
				);
				// The PATCH returns an empty body; re-fetch so the caller sees the
				// post-update url/status/settings.
				const data = unwrap(
					await rawGetProjectBranchDataApi({
						client: this.client,
						path: {
							project_id: projectId,
							branch_id: branchId,
							database_name: databaseName,
						},
					}),
				);
				return dataApiSnapshotFromResponse(data);
			},
			{ projectId, mutating: true },
		);
	}

	async deleteProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<void> {
		try {
			await this.call(
				`deleteProjectBranchDataApi(${projectId}/${branchId}/${databaseName})`,
				async () => {
					unwrap(
						await rawDeleteProjectBranchDataApi({
							client: this.client,
							path: {
								project_id: projectId,
								branch_id: branchId,
								database_name: databaseName,
							},
						}),
					);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			if (err instanceof PlatformError && err.code === ErrorCode.NotFound)
				return;
			throw err;
		}
	}

	// ─── Realtime ──────────────────────────────────────────────────────────────

	async getProjectBranchRealtime(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSnapshot> {
		return this.call(
			`getProjectBranchRealtime(${projectId}/${branchId})`,
			async () =>
				realtimeSnapshotFromApi(
					unwrap(
						await rawGetProjectBranchRealtime({
							client: this.client,
							path: {
								project_id: projectId,
								branch_id: branchId,
							},
						}),
					),
				),
			{ projectId },
		);
	}

	async getProjectBranchRealtimeSecret(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSecret> {
		return this.call(
			`getProjectBranchRealtimeSecret(${projectId}/${branchId})`,
			async () =>
				realtimeSecretFromApi(
					unwrap(
						await rawGetProjectBranchRealtimeSecret({
							client: this.client,
							path: {
								project_id: projectId,
								branch_id: branchId,
							},
						}),
					),
				),
			{ projectId },
		);
	}

	async enableProjectBranchRealtime(
		projectId: string,
		branchId: string,
		input?: ConfigureRealtimeInput,
	): Promise<void> {
		await this.call(
			`enableProjectBranchRealtime(${projectId}/${branchId})`,
			async () => {
				unwrap(
					await rawEnableProjectBranchRealtime({
						client: this.client,
						path: {
							project_id: projectId,
							branch_id: branchId,
						},
						body: realtimeOptionsToApi(input),
					}),
				);
			},
			{ projectId, mutating: true },
		);
	}

	async disableProjectBranchRealtime(
		projectId: string,
		branchId: string,
	): Promise<void> {
		await this.call(
			`disableProjectBranchRealtime(${projectId}/${branchId})`,
			async () => {
				unwrap(
					await rawDisableProjectBranchRealtime({
						client: this.client,
						path: {
							project_id: projectId,
							branch_id: branchId,
						},
					}),
				);
			},
			{ projectId, mutating: true },
		);
	}

	// ─── Postgres extensions ───────────────────────────────────────────────────

	async listDatabaseExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<NeonExtensionSnapshot[]> {
		const op = `listDatabaseExtensions(${projectId}/${branchId})`;
		const body = await this.call(
			op,
			async () =>
				runDatabaseSql(
					op,
					await this.ownerConnectionUri(
						projectId,
						branchId,
						databaseName,
					),
					{
						query: "SELECT a.name, e.extversion AS installed_version FROM pg_available_extensions a LEFT JOIN pg_extension e ON e.extname = a.name WHERE a.name = ANY($1::text[]) ORDER BY a.name",
						params: [
							postgresTextArray(names.map(extensionIdentifier)),
						],
					},
				),
			{ projectId },
		);
		const parsed = extensionRowsSchema.safeParse(body);
		if (!parsed.success) {
			throw new PlatformError(
				ErrorCode.InternalError,
				`${op} failed: the Neon SQL endpoint returned rows in an unexpected shape.`,
				{ details: { op } },
			);
		}
		return parsed.data.rows.map((row) =>
			row.installed_version === null
				? { name: row.name }
				: { name: row.name, installedVersion: row.installed_version },
		);
	}

	async createDatabaseExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<void> {
		const op = `createDatabaseExtensions(${projectId}/${branchId})`;
		await this.runDatabaseTransaction(
			op,
			projectId,
			branchId,
			databaseName,
			names.map(
				(name) =>
					`CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(extensionIdentifier(name))} CASCADE`,
			),
		);
	}

	async dropDatabaseExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<void> {
		const op = `dropDatabaseExtensions(${projectId}/${branchId})`;
		await this.runDatabaseTransaction(
			op,
			projectId,
			branchId,
			databaseName,
			names.map(
				(name) =>
					`DROP EXTENSION IF EXISTS ${quoteIdentifier(extensionIdentifier(name))}`,
			),
		);
	}

	private async runDatabaseTransaction(
		op: string,
		projectId: string,
		branchId: string,
		databaseName: string,
		statements: string[],
	): Promise<void> {
		if (statements.length === 0) return;
		await this.call(
			op,
			async () => {
				const body = await runDatabaseSql(
					op,
					await this.ownerConnectionUri(
						projectId,
						branchId,
						databaseName,
					),
					{
						queries: statements.map((query) => ({
							query,
							params: [],
						})),
					},
				);
				const results = transactionResultsSchema.safeParse(body);
				if (
					!results.success ||
					results.data.results.length !== statements.length
				) {
					throw new PlatformError(
						ErrorCode.ServerError,
						`${op} failed: the Neon SQL endpoint did not return one result per statement. The statements may or may not have run; plan again to see the current state.`,
						{ details: { op } },
					);
				}
			},
			{ projectId },
		);
	}

	/** Direct connection URI for the database's owner, who may install extensions. */
	private async ownerConnectionUri(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<string> {
		const databases = await this.listBranchDatabases(projectId, branchId);
		const database = databases.find((d) => d.name === databaseName);
		if (database === undefined) {
			throw new PlatformError(
				ErrorCode.NotFound,
				`The database to run extension statements in does not exist on branch ${branchId}.`,
				{ details: { projectId, branchId, databaseName } },
			);
		}
		const { uri } = await this.getConnectionUri(projectId, {
			branchId,
			databaseName,
			roleName: database.ownerName,
			pooled: false,
		});
		return uri;
	}

	// ─── Preview: buckets ──────────────────────────────────────────────────────

	async listBranchBuckets(
		projectId: string,
		branchId: string,
	): Promise<NeonBucketSnapshot[]> {
		try {
			return await this.call(
				`listBranchBuckets(${projectId}/${branchId})`,
				async () => {
					const data = await this.getJson(
						branchPreviewPath(projectId, branchId, "buckets"),
					);
					const parsed = bucketsListResponseSchema.parse(data);
					return parsed.buckets.map(bucketToSnapshot);
				},
				{ projectId },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Object storage (buckets)");
		}
	}

	async createBranchBucket(
		projectId: string,
		branchId: string,
		input: CreateBucketInput,
	): Promise<NeonBucketSnapshot> {
		return this.call(
			`createBranchBucket(${projectId}/${branchId}/${input.name})`,
			async () => {
				const data = await this.postJson(
					branchPreviewPath(projectId, branchId, "buckets"),
					{
						name: input.name,
						...(input.accessLevel
							? { access_level: input.accessLevel }
							: {}),
					},
				);
				const parsed = bucketResponseSchema.parse(data);
				return bucketToSnapshot(parsed.bucket);
			},
			{ projectId, mutating: true },
		);
	}

	async deleteBranchBucket(
		projectId: string,
		branchId: string,
		bucketName: string,
	): Promise<void> {
		await this.call(
			`deleteBranchBucket(${projectId}/${branchId}/${bucketName})`,
			async () => {
				await this.deleteJson(
					`${branchPreviewPath(projectId, branchId, "buckets")}/${encodeURIComponent(bucketName)}`,
				);
			},
			{ projectId, mutating: true },
		);
	}

	async getProjectBranchStorage(
		projectId: string,
		branchId: string,
	): Promise<NeonBranchStorageSnapshot | null> {
		try {
			return await this.call(
				`getProjectBranchStorage(${projectId}/${branchId})`,
				async () => {
					const data = await this.getJson(
						`/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/storage`,
					);
					const parsed = branchStorageSchema.parse(data);
					return {
						s3Endpoint: parsed.s3_endpoint,
						region: parsed.region,
						forcePathStyle: parsed.force_path_style,
					};
				},
				{ projectId },
			);
		} catch (err) {
			// 404 BranchStorageNotEnabled → storage not usable on this branch; let the
			// caller decide (fetchEnv throws a clear "enable storage first" error).
			if (err instanceof PlatformError && err.code === ErrorCode.NotFound)
				return null;
			throw previewUnavailableError(err, "Object storage");
		}
	}

	// ─── Preview: functions ────────────────────────────────────────────────────

	async listBranchFunctions(
		projectId: string,
		branchId: string,
	): Promise<NeonFunctionSnapshot[]> {
		try {
			return await this.call(
				`listBranchFunctions(${projectId}/${branchId})`,
				async () =>
					collectCursorPages(async (cursor) => {
						const data = await this.getJson(
							branchPreviewPath(projectId, branchId, "functions"),
							{ limit: 100, cursor },
						);
						const parsed = functionsListResponseSchema.parse(data);
						return {
							items: parsed.functions.map(functionToSnapshot),
							...(parsed.pagination?.next
								? { next: parsed.pagination.next }
								: {}),
						};
					}),
				{ projectId },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Functions");
		}
	}

	async deleteBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
	): Promise<void> {
		await this.call(
			`deleteBranchFunction(${projectId}/${branchId}/${slug})`,
			async () => {
				await this.deleteJson(
					`${branchPreviewPath(projectId, branchId, "functions")}/${encodeURIComponent(slug)}`,
				);
			},
			{ projectId, mutating: true },
		);
	}

	async deployBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
		input: DeployFunctionInput,
	): Promise<NeonFunctionDeploymentSnapshot> {
		return this.call(
			`deployBranchFunction(${projectId}/${branchId}/${slug})`,
			async () => {
				const data = await this.postMultipart(
					`${branchPreviewPath(projectId, branchId, "functions")}/${encodeURIComponent(slug)}/deployments`,
					input,
				);
				const parsed = functionDeploymentResponseSchema.parse(data);
				return deploymentToSnapshot(parsed.deployment);
			},
			{ projectId, mutating: true },
		);
	}

	async getBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
	): Promise<NeonFunctionSnapshot> {
		return this.call(
			`getBranchFunction(${projectId}/${branchId}/${slug})`,
			async () => {
				const data = await this.getJson(
					`${branchPreviewPath(projectId, branchId, "functions")}/${encodeURIComponent(slug)}`,
				);
				return functionToSnapshot(
					functionGetResponseSchema.parse(data).function,
				);
			},
			{ projectId },
		);
	}

	async updateBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
		input: { name: string },
	): Promise<NeonFunctionSnapshot> {
		return this.call(
			`updateBranchFunction(${projectId}/${branchId}/${slug})`,
			async () => {
				const data = await this.patchJson(
					`${branchPreviewPath(projectId, branchId, "functions")}/${encodeURIComponent(slug)}`,
					{ name: input.name },
				);
				return functionToSnapshot(
					functionGetResponseSchema.parse(data).function,
				);
			},
			{ projectId, mutating: true },
		);
	}

	async listBranchTriggers(
		projectId: string,
		branchId: string,
	): Promise<NeonTriggerSnapshot[]> {
		try {
			return await this.call(
				`listBranchTriggers(${projectId}/${branchId})`,
				async () => {
					const data = await this.getJson(
						triggersPath(projectId, branchId),
					);
					const parsed = triggersListResponseSchema.parse(data);
					return parsed.triggers.map(triggerToSnapshot);
				},
				{ projectId },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Function triggers");
		}
	}

	async createBranchTrigger(
		projectId: string,
		branchId: string,
		input: CreateTriggerInput,
	): Promise<NeonTriggerSnapshot> {
		try {
			return await this.call(
				`createBranchTrigger(${projectId}/${branchId}/${input.name})`,
				async () => {
					const data = await this.postJson(
						triggersPath(projectId, branchId),
						createTriggerRequestBody(input),
					);
					const parsed = triggerResponseSchema.parse(data);
					return triggerToSnapshot(parsed.trigger);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Function triggers");
		}
	}

	async updateBranchTrigger(
		projectId: string,
		branchId: string,
		triggerId: string,
		input: UpdateTriggerInput,
	): Promise<NeonTriggerSnapshot> {
		try {
			return await this.call(
				`updateBranchTrigger(${projectId}/${branchId}/${triggerId})`,
				async () => {
					const data = await this.patchJson(
						`${triggersPath(projectId, branchId)}/${encodeURIComponent(triggerId)}`,
						updateTriggerRequestBody(input),
					);
					const parsed = triggerResponseSchema.parse(data);
					return triggerToSnapshot(parsed.trigger);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Function triggers");
		}
	}

	async deleteBranchTrigger(
		projectId: string,
		branchId: string,
		triggerId: string,
	): Promise<void> {
		await this.call(
			`deleteBranchTrigger(${projectId}/${branchId}/${triggerId})`,
			async () => {
				await this.deleteJson(
					`${triggersPath(projectId, branchId)}/${encodeURIComponent(triggerId)}`,
				);
			},
			{ projectId, mutating: true },
		);
	}

	async listBranchCustomDomains(
		projectId: string,
		branchId: string,
	): Promise<NeonCustomDomainSnapshot[]> {
		try {
			return await this.call(
				`listBranchCustomDomains(${projectId}/${branchId})`,
				async () =>
					collectCursorPages(async (cursor) => {
						const data = await this.getJson(
							customDomainsPath(projectId, branchId),
							{
								limit: CUSTOM_DOMAINS_LIST_LIMIT,
								...(cursor ? { cursor } : {}),
							},
						);
						const parsed =
							customDomainsListResponseSchema.parse(data);
						return {
							items: parsed.custom_domains.map(
								customDomainToSnapshot,
							),
							...(parsed.pagination?.next
								? { next: parsed.pagination.next }
								: {}),
						};
					}),
				{ projectId },
			);
		} catch (err) {
			throw customDomainsUnavailableError(err);
		}
	}

	async registerBranchCustomDomain(
		projectId: string,
		branchId: string,
		input: { domain: string; functionSlug: string },
	): Promise<NeonCustomDomainSnapshot> {
		try {
			return await this.call(
				`registerBranchCustomDomain(${projectId}/${branchId}/${input.domain})`,
				async () => {
					const data = await this.postJson(
						customDomainsPath(projectId, branchId),
						{
							domain: input.domain,
							entity_type: "function",
							entity_id: input.functionSlug,
						},
					);
					return customDomainToSnapshot(
						customDomainApiSchema.parse(data),
					);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			throw customDomainsUnavailableError(err);
		}
	}

	async deleteBranchCustomDomain(
		projectId: string,
		branchId: string,
		domain: string,
	): Promise<void> {
		try {
			await this.call(
				`deleteBranchCustomDomain(${projectId}/${branchId}/${domain})`,
				async () => {
					await this.deleteJson(
						`${customDomainsPath(projectId, branchId)}/${encodeURIComponent(domain)}`,
					);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			throw customDomainsUnavailableError(err);
		}
	}

	// ─── Preview: AI Gateway ───────────────────────────────────────────────────
	//
	// No methods: the AI Gateway is always available on a branch (credential-gated, not
	// per-branch provisioned). There is no control-plane enable/disable/status route — the
	// gateway is reached at the branch host with a credential carrying `ai_gateway:invoke`.
	// `preview.aiGateway` only drives that credential scope and the
	// `NEON_AI_GATEWAY_*` env vars (see `@neon/env`); nothing is provisioned here, so
	// `plan` / `apply` never touch an AI Gateway route and can't fail on its availability.

	// ─── Preview: branch-scoped credentials ──────────────────────────────────

	async createCredential(
		projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): Promise<NeonCredentialSecret> {
		try {
			return await this.call(
				`createCredential(${projectId}/${branchId})`,
				async () => {
					const data = await this.postJson(
						credentialsPath(projectId, branchId),
						{
							scopes: input.scopes,
							principal_type: input.principalType,
							...(input.functionId
								? { function_id: input.functionId }
								: {}),
							...(input.name ? { name: input.name } : {}),
						},
					);
					const parsed = createCredentialResponseSchema.parse(data);
					return createCredentialToSnapshot(parsed);
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Branch credentials");
		}
	}

	async listCredentials(
		projectId: string,
		branchId: string,
	): Promise<NeonCredentialMeta[]> {
		try {
			return await this.call(
				`listCredentials(${projectId}/${branchId})`,
				async () => {
					const data = await this.getJson(
						credentialsPath(projectId, branchId),
					);
					const parsed = listCredentialsResponseSchema.parse(data);
					return parsed.credentials.map(credentialMetaToSnapshot);
				},
				{ projectId },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Branch credentials");
		}
	}

	async revealCredential(
		projectId: string,
		branchId: string,
		tokenId: string,
	): Promise<NeonCredentialReveal> {
		try {
			return await this.call(
				`revealCredential(${projectId}/${branchId}/${tokenId})`,
				async () => {
					const data = await this.postJson(
						`${credentialsPath(projectId, branchId)}/${encodeURIComponent(tokenId)}/reveal`,
						{},
					);
					const parsed = revealCredentialResponseSchema.parse(data);
					return {
						tokenId: parsed.token_id,
						apiToken: parsed.api_token,
						s3SecretAccessKey: parsed.s3_secret_access_key,
					};
				},
				{ projectId, mutating: true },
			);
		} catch (err) {
			throw previewUnavailableError(err, "Branch credentials");
		}
	}

	async revokeCredential(
		projectId: string,
		branchId: string,
		tokenId: string,
	): Promise<void> {
		await this.call(
			`revokeCredential(${projectId}/${branchId}/${tokenId})`,
			async () => {
				await this.deleteJson(
					`${credentialsPath(projectId, branchId)}/${encodeURIComponent(tokenId)}`,
				);
			},
			{ projectId, mutating: true },
		);
	}
}

function branchPreviewPath(
	projectId: string,
	branchId: string,
	resource: "buckets" | "functions",
): string {
	return `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/${resource}`;
}

function credentialsPath(projectId: string, branchId: string): string {
	return `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/credentials`;
}

function triggersPath(projectId: string, branchId: string): string {
	return `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/triggers`;
}

function customDomainsPath(projectId: string, branchId: string): string {
	return `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/custom-domains`;
}

function withQuery(
	path: string,
	query?: Record<string, string | number | undefined>,
): string {
	if (!query) return path;
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query)) {
		if (value === undefined) continue;
		params.set(key, String(value));
	}
	const qs = params.toString();
	return qs.length > 0 ? `${path}?${qs}` : path;
}

function customDomainToSnapshot(
	data: z.infer<typeof customDomainApiSchema>,
): NeonCustomDomainSnapshot {
	return {
		domain: data.domain,
		entityType: data.entity_type,
		entityId: data.entity_id,
		cnameTarget: data.cname_target,
	};
}

function triggerToSnapshot(
	data: z.infer<typeof triggerApiSchema>,
): NeonTriggerSnapshot {
	if (data.type === "schedule") {
		return {
			type: "schedule",
			triggerId: data.trigger_id,
			name: data.name,
			functionSlug: data.function_slug,
			functionPath: data.function_path,
			cron: data.schedule.cron,
			enabled: data.enabled,
			inherited: data.inherited,
			nextRunAt: data.next_run_at,
		};
	}
	return {
		type: "storage_object_created",
		triggerId: data.trigger_id,
		name: data.name,
		functionSlug: data.function_slug,
		functionPath: data.function_path,
		bucketName: data.storage_object_created.bucket_name,
		...(data.storage_object_created.prefix !== undefined
			? { prefix: data.storage_object_created.prefix }
			: {}),
		enabled: data.enabled,
		inherited: data.inherited,
	};
}

function createTriggerRequestBody(
	input: CreateTriggerInput,
): Record<string, unknown> {
	if (input.type === "storage_object_created") {
		return {
			type: "storage_object_created",
			name: input.name,
			function_slug: input.functionSlug,
			storage_object_created: {
				bucket_name: input.bucketName,
				...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
			},
			...(input.functionPath !== undefined
				? { function_path: input.functionPath }
				: {}),
			...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
		};
	}
	return {
		type: "schedule",
		name: input.name,
		function_slug: input.functionSlug,
		schedule: { cron: input.cron },
		...(input.functionPath !== undefined
			? { function_path: input.functionPath }
			: {}),
		...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
	};
}

function updateTriggerRequestBody(
	input: UpdateTriggerInput,
): Record<string, unknown> {
	if (input.type === "storage_object_created") {
		return {
			type: "storage_object_created",
			...(input.name !== undefined ? { name: input.name } : {}),
			...(input.functionSlug !== undefined
				? { function_slug: input.functionSlug }
				: {}),
			...(input.functionPath !== undefined
				? { function_path: input.functionPath }
				: {}),
			...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
			...(input.bucketName !== undefined
				? {
						storage_object_created: {
							bucket_name: input.bucketName,
							...(input.prefix !== undefined
								? { prefix: input.prefix }
								: {}),
						},
					}
				: {}),
		};
	}
	return {
		type: "schedule",
		...(input.name !== undefined ? { name: input.name } : {}),
		...(input.functionSlug !== undefined
			? { function_slug: input.functionSlug }
			: {}),
		...(input.cron !== undefined ? { schedule: { cron: input.cron } } : {}),
		...(input.functionPath !== undefined
			? { function_path: input.functionPath }
			: {}),
		...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
	};
}

function createCredentialToSnapshot(
	data: z.infer<typeof createCredentialResponseSchema>,
): NeonCredentialSecret {
	const snapshot: NeonCredentialSecret = {
		tokenId: data.token_id,
		tokenIdShort: data.token_id_short,
		apiToken: data.api_token,
		s3SecretAccessKey: data.s3_secret_access_key,
		scopes: data.scopes,
		branchId: data.branch_id,
		createdAt: data.created_at,
	};
	if (data.name !== undefined) snapshot.name = data.name;
	if (data.expires_at !== undefined) snapshot.expiresAt = data.expires_at;
	return snapshot;
}

function credentialMetaToSnapshot(
	data: z.infer<typeof credentialMetaSchema>,
): NeonCredentialMeta {
	const snapshot: NeonCredentialMeta = {
		tokenId: data.token_id,
		tokenIdShort: data.token_id_short,
		scopes: data.scopes,
		principalType: data.principal_type,
		createdAt: data.created_at,
	};
	if (data.name !== undefined) snapshot.name = data.name;
	if (data.function_id !== undefined) snapshot.functionId = data.function_id;
	if (data.branch_id !== undefined) snapshot.branchId = data.branch_id;
	if (data.last_used_at !== undefined)
		snapshot.lastUsedAt = data.last_used_at;
	if (data.revoked_at !== undefined) snapshot.revokedAt = data.revoked_at;
	if (data.expires_at !== undefined) snapshot.expiresAt = data.expires_at;
	return snapshot;
}

function bucketToSnapshot(
	bucket: z.infer<typeof bucketSchema>,
): NeonBucketSnapshot {
	return {
		name: bucket.name,
		accessLevel: normalizeBucketAccessLevel(bucket.access_level),
	};
}

/**
 * The Neon API returns `access_level` as a free-form string (per the API guidelines:
 * responses use plain strings, not enums). Map the known values onto our union and treat
 * anything else as `private` — the safe default for an unrecognised access level.
 */
function normalizeBucketAccessLevel(
	value: string | undefined,
): BucketAccessLevel {
	return value === "public_read" ? "public_read" : "private";
}

function functionToSnapshot(
	fn: z.infer<typeof neonFunctionSchema>,
): NeonFunctionSnapshot {
	const snapshot: NeonFunctionSnapshot = {
		id: fn.id,
		slug: fn.slug,
		name: fn.name,
		invocationUrl: fn.invocation_url,
	};
	if (fn.active_deployment) {
		snapshot.activeDeploymentId = fn.active_deployment.id;
	}
	if (fn.current_deployment) {
		snapshot.currentDeployment = deploymentToSnapshot(
			fn.current_deployment,
		);
	}
	const runtime =
		fn.active_deployment?.runtime ?? fn.current_deployment?.runtime;
	if (runtime !== undefined) snapshot.runtime = runtime;
	return snapshot;
}

function deploymentToSnapshot(
	deployment: z.infer<typeof functionDeploymentSchema>,
): NeonFunctionDeploymentSnapshot {
	return {
		id: deployment.id,
		status: normalizeDeploymentStatus(deployment.status),
		...(deployment.error === undefined ? {} : { error: deployment.error }),
		...(deployment.created_at === undefined
			? {}
			: { createdAt: deployment.created_at }),
	};
}

function normalizeDeploymentStatus(
	value: string,
): NeonFunctionDeploymentSnapshot["status"] {
	switch (value) {
		case "pending":
		case "building":
		case "completed":
		case "failed":
			return value;
		default:
			// Unknown status from a newer server — surface as `pending` rather than throwing,
			// matching the API guideline that clients treat undocumented enum values leniently.
			return "pending";
	}
}

/**
 * Whether an error from a Preview-feature read means the feature simply isn't available
 * for this project/branch/region (as opposed to a real, transient failure). Neon signals
 * this a few ways: a 404 "this route does not exist" (the route isn't deployed at all), or
 * a 503/4xx whose message says the platform feature is "not available" / "not enabled".
 *
 * Callers do **not** swallow this into an empty result — touching a Preview feature that
 * isn't available is surfaced as a {@link previewUnavailableError} so `plan` / `status` /
 * `pull` (and `neon dev`) fail clearly instead of, say, planning to create resources the
 * API will refuse to create.
 */
export function isPreviewFeatureUnavailable(err: unknown): boolean {
	if (!(err instanceof PlatformError)) return false;
	const status = err.details.status;
	const message =
		typeof err.details.neonMessage === "string"
			? err.details.neonMessage.toLowerCase()
			: "";
	const mentionsUnavailable =
		message.includes("not available") ||
		message.includes("does not exist") ||
		message.includes("not enabled");
	return (
		mentionsUnavailable &&
		(status === 503 || status === 404 || status === 501)
	);
}

/**
 * Reason phrase for the handful of HTTP statuses a Preview-feature read can surface as
 * "unavailable". Used to print a short `HTTP <status> <reason>` line (not a stack trace),
 * so the message reads like the API response the user would see in a tool like curl.
 */
const HTTP_STATUS_TEXT: Record<number, string> = {
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	500: "Internal Server Error",
	501: "Not Implemented",
	503: "Service Unavailable",
};

const PLATFORM_FEATURE_REGIONS =
	"AWS US East (Ohio) (`aws-us-east-2`), AWS US East (N. Virginia) (`aws-us-east-1`), AWS Europe (Frankfurt) (`aws-eu-central-1`), and AWS Asia Pacific (Singapore) (`aws-ap-southeast-1`)";

const PLATFORM_FEATURE_REGION_GUIDANCE =
	"Neon features (Functions, Object Storage, and the AI Gateway) are currently only available in " +
	`${PLATFORM_FEATURE_REGIONS}; more regions are coming shortly. Run \`neon link\` to link or create a new project in one of those regions.`;

const PLATFORM_FEATURE_REGION_GUIDANCE_SHORT =
	"Neon features are currently only available in " +
	`${PLATFORM_FEATURE_REGIONS}; more regions are coming shortly. Run \`neon link\` to link or create a new project in one of those regions.`;

/**
 * True when the Neon API body indicates the feature isn't deployed for this project's
 * region (as opposed to a transient 503 incident).
 */
function isRegionUnavailableNeonMessage(
	neonMessage: string | undefined,
): boolean {
	if (!neonMessage) return false;
	const lower = neonMessage.toLowerCase();
	return (
		lower.includes("not available for this region") ||
		lower.includes("not available for this project") ||
		lower.includes("platform functions not available") ||
		lower.includes("platform service not available")
	);
}

/**
 * Per-status guidance for a platform feature that came back "unavailable". These features
 * roll out region by region, so we tailor the next step instead of emitting one catch-all:
 *
 * - 404 / 501, or an API message that names region/project unavailability — the route
 *   isn't deployed for this project's region.
 * - 503 without a region-unavailable body — the route exists but is refusing right now;
 *   Neon may be having a transient incident. Retry; if it persists check neonstatus.com.
 * - anything else — point at the region requirement.
 *
 * Only statuses {@link isPreviewFeatureUnavailable} accepts (404/501/503) actually reach
 * this, so there is intentionally no 401/403 branch — those never classify as "unavailable".
 */
function platformFeatureUnavailableHint(
	status: number | undefined,
	neonMessage: string | undefined,
): string {
	if (
		isRegionUnavailableNeonMessage(neonMessage) ||
		status === 404 ||
		status === 501
	) {
		return PLATFORM_FEATURE_REGION_GUIDANCE;
	}
	if (status === 503) {
		return "The endpoint is reachable but refused the request — Neon may be having a transient incident. Retry shortly; if it keeps failing, check https://neonstatus.com and contact Neon support.";
	}
	return PLATFORM_FEATURE_REGION_GUIDANCE_SHORT;
}

const CUSTOM_DOMAINS_UNAVAILABLE_HINT =
	"Custom domains are enabled per project; deploying functions does not enable them. Remove `customDomains` from the function in neon.ts to continue deploying functions.";

/**
 * Custom-domain 404s in Functions-capable regions are project enablement, not a
 * missing-region problem.
 */
export function customDomainsUnavailableError(err: unknown): unknown {
	if (!isPreviewFeatureUnavailable(err)) return err;
	const details = err instanceof PlatformError ? err.details : {};
	const status =
		typeof details.status === "number" ? details.status : undefined;
	const neonMessage =
		typeof details.neonMessage === "string"
			? details.neonMessage
			: undefined;
	const requestId =
		typeof details.requestId === "string" ? details.requestId : undefined;

	const statusText = status ? HTTP_STATUS_TEXT[status] : undefined;
	const apiParts = [
		status
			? `HTTP ${status}${statusText ? ` ${statusText}` : ""}`
			: undefined,
		neonMessage ? `Neon API said: "${neonMessage}"` : undefined,
		requestId ? `request id ${requestId}` : undefined,
	].filter((part): part is string => part !== undefined);
	const apiContext = apiParts.length > 0 ? ` (${apiParts.join("; ")})` : "";

	const hint =
		status === 503 && !isRegionUnavailableNeonMessage(neonMessage)
			? "The endpoint is reachable but refused the request — Neon may be having a transient incident. Retry shortly; if it keeps failing, check https://neonstatus.com and contact Neon support."
			: CUSTOM_DOMAINS_UNAVAILABLE_HINT;

	return new PlatformError(
		ErrorCode.FeatureUnavailable,
		[
			`Custom domains aren't available for this Neon project${apiContext}.`,
			hint,
		].join(" "),
		{
			cause: err,
			details: {
				feature: "Custom domains",
				...(status !== undefined ? { status } : {}),
				...(requestId !== undefined ? { requestId } : {}),
			},
		},
	);
}

/**
 * Convert a Preview-feature error into a clear {@link PlatformError} when the feature is
 * unavailable for the project; otherwise pass the original error through unchanged so a
 * genuine failure (auth, transient 5xx, …) keeps its specific code and message.
 *
 * The message names the failing feature, summarizes the response in one short
 * `HTTP <status> <reason>` line, includes the raw Neon API message + request id,
 * gives status-specific guidance (see {@link platformFeatureUnavailableHint}),
 * and offers removing the feature from the policy as an escape hatch.
 * `status`/`neonMessage`/`requestId` are also kept on `details` for programmatic consumers.
 */
export function previewUnavailableError(
	err: unknown,
	featureLabel: string,
): unknown {
	if (!isPreviewFeatureUnavailable(err)) return err;
	const details = err instanceof PlatformError ? err.details : {};
	const status =
		typeof details.status === "number" ? details.status : undefined;
	const neonMessage =
		typeof details.neonMessage === "string"
			? details.neonMessage
			: undefined;
	const requestId =
		typeof details.requestId === "string" ? details.requestId : undefined;

	// One short status line + the raw API message + request id — never a stack trace.
	const statusText = status ? HTTP_STATUS_TEXT[status] : undefined;
	const apiParts = [
		status
			? `HTTP ${status}${statusText ? ` ${statusText}` : ""}`
			: undefined,
		neonMessage ? `Neon API said: "${neonMessage}"` : undefined,
		requestId ? `request id ${requestId}` : undefined,
	].filter((part): part is string => part !== undefined);
	const apiContext = apiParts.length > 0 ? ` (${apiParts.join("; ")})` : "";

	return new PlatformError(
		ErrorCode.FeatureUnavailable,
		[
			`${featureLabel} isn't available for this Neon project${apiContext}.`,
			platformFeatureUnavailableHint(status, neonMessage),
			"If you don't need it, remove the corresponding feature from your neon.ts and re-run.",
		].join(" "),
		{
			cause: err,
			details: {
				feature: featureLabel,
				...(status !== undefined ? { status } : {}),
				...(neonMessage !== undefined ? { neonMessage } : {}),
				...(requestId !== undefined ? { requestId } : {}),
			},
		},
	);
}

function neonAuthResponseToSnapshot(
	data: z.infer<typeof neonAuthResponseSchema>,
): NeonAuthSnapshot {
	const snapshot: NeonAuthSnapshot = {
		projectId: data.auth_provider_project_id,
		jwksUrl: data.jwks_url,
	};
	if (data.pub_client_key !== undefined) {
		snapshot.publishableClientKey = data.pub_client_key;
	}
	if (data.secret_server_key !== undefined) {
		snapshot.secretServerKey = data.secret_server_key;
	}
	if (data.base_url) snapshot.baseUrl = data.base_url;
	if (data.name !== undefined) snapshot.appName = data.name;
	if (data.auth_provider !== undefined)
		snapshot.authProvider = data.auth_provider;
	return snapshot;
}

/**
 * A 409 from enabling Neon Auth on a branch that still has no integration. The cause is
 * whatever the API says (for example an existing `neon_auth` schema), so its message replaces
 * the generic name-collision hint that `wrapNeonError` adds to every 409.
 */
function neonAuthProvisioningConflict(
	err: PlatformError,
	projectId: string,
	branchId: string,
): PlatformError {
	const { neonMessage, requestId } = err.details;
	const requestIdSuffix =
		typeof requestId === "string" ? ` (request id ${requestId})` : "";
	const reason =
		typeof neonMessage === "string"
			? `Neon API said: "${neonMessage}"${requestIdSuffix}.`
			: `Neon Auth is not enabled on this branch and could not be provisioned (HTTP 409)${requestIdSuffix}.`;
	return new PlatformError(
		ErrorCode.Conflict,
		`enableNeonAuth(${projectId}/${branchId}) failed: ${reason}`,
		{ cause: err, details: err.details },
	);
}

export function createNeonAuthRestInput(input: {
	databaseName?: string;
}): CreateNeonAuthRestInput {
	return {
		auth_provider: "better_auth",
		...(input.databaseName ? { database_name: input.databaseName } : {}),
	};
}

/**
 * Build the `multipart/form-data` body for a function deployment, matching the public
 * `FunctionDeployRequest` schema (`POST .../functions/{slug}/deployments`):
 *
 * - `zip` — the bundle as a binary part (named `bundle.zip`).
 * - `runtime` — the function runtime.
 * - `environment` — the secrets as a single JSON-encoded string→string map (multipart can't
 *   carry a typed object part), omitted entirely when there are none.
 * - `config` — the config variables, encoded and omitted the same way.
 *
 * Pure (no I/O) so it can be unit-tested against the spec without stubbing `fetch`.
 */
export function buildFunctionDeployForm(input: DeployFunctionInput): FormData {
	const form = new FormData();
	form.set(
		"zip",
		new Blob([input.bundle as BlobPart], { type: "application/zip" }),
		"bundle.zip",
	);
	form.set("runtime", input.runtime);
	if (Object.keys(input.environment).length > 0) {
		form.set("environment", JSON.stringify(input.environment));
	}
	if (input.config && Object.keys(input.config).length > 0) {
		form.set("config", JSON.stringify(input.config));
	}
	return form;
}

/**
 * Read a response body as JSON, tolerating non-JSON. Some Neon routes return a plain-text
 * body (e.g. a 404 `"this route does not exist"` for a Preview feature not enabled in the
 * project/region). Parsing that with `JSON.parse` used to throw a cryptic
 * `SyntaxError: Unexpected token …`, which — because parsing happens before the `res.ok`
 * check in {@link request} — masked the real HTTP status. We instead return the raw text
 * wrapped as `{ message }` so the status-based error path in `request` / `wrapNeonError`
 * runs and produces a proper {@link PlatformError} (e.g. `NotFound`), and a non-error body
 * that simply isn't JSON degrades to text rather than crashing.
 */
export async function readJsonBody(res: Response): Promise<unknown> {
	const text = await res.text();
	if (text.trim() === "") return {};
	try {
		return JSON.parse(text);
	} catch {
		return { message: text.trim() };
	}
}

function projectToSnapshot(
	project: Project | ProjectListItem,
): NeonProjectSnapshot {
	const defaults = project.default_endpoint_settings;
	const snapshot: NeonProjectSnapshot = {
		id: project.id,
		name: project.name,
		regionId: project.region_id,
		pgVersion: project.pg_version,
	};
	if (project.org_id) snapshot.orgId = project.org_id;
	if (defaults) {
		const compute = defaultsToComputeSettings(defaults);
		if (compute) snapshot.defaultEndpointSettings = compute;
	}
	return snapshot;
}

function branchToSnapshot(branch: Branch): NeonBranchSnapshot {
	const snapshot: NeonBranchSnapshot = {
		id: branch.id,
		name: branch.name,
		isDefault: branch.default,
		protected: branch.protected === true,
	};
	if (branch.parent_id) snapshot.parentId = branch.parent_id;
	if (branch.expires_at) snapshot.expiresAt = branch.expires_at;
	return snapshot;
}

function endpointToSnapshot(endpoint: Endpoint): NeonEndpointSnapshot {
	return {
		id: endpoint.id,
		branchId: endpoint.branch_id,
		type: endpoint.type === "read_only" ? "read_only" : "read_write",
		host: endpoint.host,
		autoscalingLimitMinCu:
			endpoint.autoscaling_limit_min_cu as ComputeSettings["autoscalingLimitMinCu"],
		autoscalingLimitMaxCu:
			endpoint.autoscaling_limit_max_cu as ComputeSettings["autoscalingLimitMaxCu"],
		suspendTimeout: formatSuspendTimeout(endpoint.suspend_timeout_seconds),
	};
}

function roleToSnapshot(role: Role): NeonRoleSnapshot {
	return {
		name: role.name,
		branchId: role.branch_id,
		protected: role.protected ?? false,
	};
}

function databaseToSnapshot(database: Database): NeonDatabaseSnapshot {
	return {
		name: database.name,
		branchId: database.branch_id,
		ownerName: database.owner_name,
	};
}

function computeSettingsToDefaults(
	settings: ComputeSettings,
): DefaultEndpointSettings {
	const out: DefaultEndpointSettings = {};
	if (settings.autoscalingLimitMinCu !== undefined)
		out.autoscaling_limit_min_cu = settings.autoscalingLimitMinCu;
	if (settings.autoscalingLimitMaxCu !== undefined)
		out.autoscaling_limit_max_cu = settings.autoscalingLimitMaxCu;
	if (settings.suspendTimeout !== undefined) {
		const parsed = parseSuspendTimeout(settings.suspendTimeout);
		if ("error" in parsed) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				`Invalid suspendTimeout: ${parsed.error}`,
			);
		}
		out.suspend_timeout_seconds = parsed.seconds;
	}
	return out;
}

function computeSettingsToEndpointOptions(settings: ComputeSettings): {
	autoscaling_limit_min_cu?: number;
	autoscaling_limit_max_cu?: number;
	suspend_timeout_seconds?: number;
} {
	const out: {
		autoscaling_limit_min_cu?: number;
		autoscaling_limit_max_cu?: number;
		suspend_timeout_seconds?: number;
	} = {};
	if (settings.autoscalingLimitMinCu !== undefined)
		out.autoscaling_limit_min_cu = settings.autoscalingLimitMinCu;
	if (settings.autoscalingLimitMaxCu !== undefined)
		out.autoscaling_limit_max_cu = settings.autoscalingLimitMaxCu;
	if (settings.suspendTimeout !== undefined) {
		const parsed = parseSuspendTimeout(settings.suspendTimeout);
		if ("error" in parsed) {
			throw new PlatformError(
				ErrorCode.InvalidConfig,
				`Invalid suspendTimeout: ${parsed.error}`,
			);
		}
		out.suspend_timeout_seconds = parsed.seconds;
	}
	return out;
}

function defaultsToComputeSettings(
	defaults: DefaultEndpointSettings,
): ComputeSettings | undefined {
	const out: ComputeSettings = {};
	if (defaults.autoscaling_limit_min_cu !== undefined)
		out.autoscalingLimitMinCu =
			defaults.autoscaling_limit_min_cu as ComputeSettings["autoscalingLimitMinCu"];
	if (defaults.autoscaling_limit_max_cu !== undefined)
		out.autoscalingLimitMaxCu =
			defaults.autoscaling_limit_max_cu as ComputeSettings["autoscalingLimitMaxCu"];
	if (defaults.suspend_timeout_seconds !== undefined)
		out.suspendTimeout = formatSuspendTimeout(
			defaults.suspend_timeout_seconds,
		);
	return Object.keys(out).length > 0 ? out : undefined;
}
