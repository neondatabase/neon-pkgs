import type {
	AuthMutation,
	NeonAuthSettingsSnapshot,
} from "./auth-settings.js";
import type { FunctionLoad } from "./function-load.js";
import type {
	AuthConfig,
	BucketAccessLevel,
	ComputeSettings,
	CredentialPrincipalType,
	CredentialScope,
	DataApiAuthProvider,
	DataApiSettings,
	FunctionRuntime,
} from "./types.js";

/**
 * Snapshot of a Neon project field set we care about. Maps onto a subset of the upstream
 * `@neondatabase/api-client` `Project` type. We do **not** widen this to the full upstream
 * shape — keeping the surface narrow makes the in-memory fake practical to maintain.
 */
export interface NeonProjectSnapshot {
	id: string;
	name: string;
	regionId: string;
	pgVersion: number;
	orgId?: string;
	defaultEndpointSettings?: ComputeSettings;
}

export interface NeonBranchSnapshot {
	id: string;
	name: string;
	parentId?: string;
	isDefault: boolean;
	/** Whether the branch is marked protected on Neon. */
	protected: boolean;
	expiresAt?: string;
}

export interface NeonEndpointSnapshot {
	id: string;
	branchId: string;
	type: "read_only" | "read_write";
	/**
	 * Compute hostname, such as `ep-cool-darkness-123456.c-2.us-east-2.aws.neon.tech`. The API
	 * always returns it; snapshots built for diffing may omit it.
	 */
	host?: string;
	autoscalingLimitMinCu: ComputeSettings["autoscalingLimitMinCu"];
	autoscalingLimitMaxCu: ComputeSettings["autoscalingLimitMaxCu"];
	suspendTimeout: ComputeSettings["suspendTimeout"];
}

export interface CreateProjectInput {
	name: string;
	regionId: string;
	pgVersion?: number;
	orgId?: string;
	defaultEndpointSettings?: ComputeSettings;
	/**
	 * Optional name for the project's auto-created default branch. When omitted, Neon
	 * uses its own default (`main`).
	 */
	defaultBranchName?: string;
}

export interface CreateBranchInput {
	name: string;
	parentId?: string;
	expiresAt?: string;
	/** When `true`, the branch is created with the `protected` flag set on Neon. */
	protected?: boolean;
	computeSettings?: ComputeSettings;
}

export interface UpdateBranchInput {
	name?: string;
	expiresAt?: string | null;
	/** When set, toggles the branch's `protected` flag on Neon. */
	protected?: boolean;
}

/**
 * A role on a Neon branch (e.g. `neondb_owner`). Passwords are never returned by
 * {@link NeonApi.listBranchRoles}; use {@link NeonApi.getConnectionUri} to fetch a URI
 * with the role's password baked in.
 */
export interface NeonRoleSnapshot {
	name: string;
	branchId: string;
	/** Whether the role is system-protected (cannot be deleted). */
	protected: boolean;
}

/**
 * A database on a Neon branch (e.g. `neondb`).
 */
export interface NeonDatabaseSnapshot {
	name: string;
	branchId: string;
	/** The role that owns the database (one role can own multiple databases). */
	ownerName: string;
}

/**
 * Bits of a Neon Auth integration. The key fields are optional because the Neon API only
 * includes them on create / rotate responses; `GET /auth` returns the public fields.
 */
export interface NeonAuthSnapshot {
	appName?: string;
	/** The Neon Auth project id (`auth_provider_project_id` on the Neon API). */
	projectId: string;
	/** Public client key (`pub_client_key`), only present on create / rotate responses. */
	publishableClientKey?: string;
	/** Secret server key (`secret_server_key`), only present on create / rotate responses. */
	secretServerKey?: string;
	/** JWKS URL for verifying tokens issued by Neon Auth. */
	jwksUrl: string;
	/** Optional base URL of the Neon Auth deployment. */
	baseUrl?: string;
	/** The provider (`auth_provider`): `better_auth`, or the legacy `stack`. */
	authProvider?: string;
}

/**
 * How a live Data API verifies tokens, in the Neon API's own spelling: `neon_auth` is Neon
 * Auth, `external` a third-party IdP's JWKS, `none` a Data API created without a provider.
 * Distinct from the policy-side {@link DataApiAuthProvider} (`"neon"` / `"external"`), which
 * has no way to say "none".
 */
export type RemoteDataApiAuthProvider = "neon_auth" | "external" | "none";

/**
 * Public, fetchable bits of a Neon Data API integration on a specific branch — the subset of
 * the Neon API `DataAPIReponse` we model. `settings` is only populated for SubZero-backed
 * integrations (the API returns `null` otherwise), so it is used for settings-drift diffing
 * when present and ignored when absent.
 */
export interface NeonDataApiSnapshot {
	/** REST endpoint URL. */
	url: string;
	/** Deployment status (e.g. `"ready"`), when reported. */
	status?: string;
	/** Current runtime settings (SubZero only); `null`/absent when not reported. */
	settings?: DataApiSettings | null;
	/**
	 * The auth provider the Data API was created with, when the API reports it. Absent for
	 * Data APIs created before the API recorded it — callers that need an answer fall back to
	 * the branch's Neon Auth state.
	 */
	authProvider?: RemoteDataApiAuthProvider;
	/** External-provider wiring, reported only alongside `authProvider: "external"`. */
	jwksUrl?: string;
	providerName?: string;
	jwtAudience?: string;
}

/**
 * Input for {@link NeonApi.enableProjectBranchDataApi} — the create-time wiring for a Data
 * API integration (the subset of the Neon API `DataAPICreateRequest` we expose; the
 * `add_default_grants` / `skip_auth_schema` create flags are intentionally not modeled).
 * `authProvider` is the friendly `"neon"` / `"external"` value (mapped to the API's
 * `neon_auth` / `external` by the adapter).
 */
export interface EnableDataApiInput {
	/** An existing Data API cannot prove this deploy provisioned Auth. */
	requireCreate?: boolean;
	authProvider?: DataApiAuthProvider;
	jwksUrl?: string;
	providerName?: string;
	jwtAudience?: string;
	settings?: DataApiSettings;
}

/** Branch-level Realtime state returned by the Neon management API. */
export interface NeonRealtimeSnapshot {
	enabled: boolean;
	pending: boolean;
	invocationUrl?: string;
	revision?: number;
	allowedOrigins?: string[];
}

/** The branch's Realtime shared secret and its asynchronous rotation state. */
export interface NeonRealtimeSecret {
	secret: string;
	pending: boolean;
}

/** Options accepted when enabling Realtime or updating its allowed origins. */
export interface ConfigureRealtimeInput {
	/** Omit to preserve the current or inherited origins. */
	allowedOrigins?: string[];
}

/** A Postgres extension the database can install, from `pg_available_extensions`. */
export interface NeonExtensionSnapshot {
	name: string;
	/** Absent when the extension is not installed. */
	installedVersion?: string;
}

/**
 * A branchable object-storage bucket (Preview). Backed by Neon's
 * branchable-storage service.
 */
export interface NeonBucketSnapshot {
	name: string;
	accessLevel: BucketAccessLevel;
}

/**
 * S3-compatible connection details for a branch's object storage (Preview) — the
 * `BranchStorage` shape from `GET /projects/{id}/branches/{id}/storage`. Non-secret: it
 * carries the endpoint/region/addressing the S3 SDK needs, while the access keys come from
 * a minted {@link NeonCredentialSecret}. `forcePathStyle` is always `true` today (Neon's
 * wildcard TLS cert puts the branch id in the subdomain, so the bucket must travel in the
 * path).
 */
export interface NeonBranchStorageSnapshot {
	/** S3-compatible endpoint URL, e.g. `https://br-….storage.<suffix>`. */
	s3Endpoint: string;
	/** AWS region string, normalized server-side (e.g. `us-east-2`, `us-east-1`). */
	region: string;
	/** Whether the S3 client must use path-style addressing (always `true` today). */
	forcePathStyle: boolean;
}

/**
 * Input for creating a bucket on a branch.
 */
export interface CreateBucketInput {
	name: string;
	accessLevel?: BucketAccessLevel;
}

/**
 * A Neon Function on a branch (Preview). Mirrors the subset of the Functions API we model:
 * the immutable `slug`, the display `name`, and the active deployment id when one exists.
 */
export interface NeonFunctionSnapshot {
	/** Opaque, stable function identifier. */
	id: string;
	/** Branch-unique slug (the invocation path segment). Immutable. */
	slug: string;
	/** Free-form display name. */
	name: string;
	/** URL at which the function is invoked. */
	invocationUrl: string;
	/** Id (platform version number) of the active deployment, when any code is deployed. */
	activeDeploymentId?: number;
	/** Most recent deployment, including in-progress and failed builds. */
	currentDeployment?: NeonFunctionDeploymentSnapshot;
	/**
	 * The runtime family the function's deployments use, such as `nodejs24`, as the API
	 * reports it for the active deployment (else the most recent one). A function's runtime
	 * never changes, so this is what a new deployment must match. Absent before the first
	 * deployment.
	 */
	runtime?: string;
}

/**
 * Input for deploying code to a function. `bundle` is the already-built ZIP archive of the
 * function source — building it (esbuild + zip) is an imperative step performed by the
 * caller, not by the {@link NeonApi} adapter.
 */
export interface DeployFunctionInput {
	bundle: Uint8Array;
	runtime: FunctionRuntime;
	/** Write-only secrets to set; `""` removes one. Names left out keep their deployed value. */
	environment: Record<string, string>;
	/** Readable config variables, patched the same way as {@link environment}. */
	config?: Record<string, string>;
}

/**
 * A function deployment (Preview).
 */
export interface NeonFunctionDeploymentSnapshot {
	/** The deployment id (monotonic per function). */
	id: number;
	status: "pending" | "building" | "completed" | "failed";
	/** The platform's reason, present only when `status` is `"failed"`. */
	error?: string;
}

interface NeonTriggerSnapshotBase {
	triggerId: string;
	name: string;
	functionSlug: string;
	functionPath: string;
	enabled: boolean;
	inherited: boolean;
}

export interface NeonScheduleTriggerSnapshot extends NeonTriggerSnapshotBase {
	type: "schedule";
	cron: string;
	nextRunAt: string | null;
}

export interface NeonStorageObjectCreatedTriggerSnapshot
	extends NeonTriggerSnapshotBase {
	type: "storage_object_created";
	bucketName: string;
	prefix?: string;
}

export type NeonTriggerSnapshot =
	| NeonScheduleTriggerSnapshot
	| NeonStorageObjectCreatedTriggerSnapshot;

export type CreateTriggerInput =
	| {
			type: "schedule";
			name: string;
			functionSlug: string;
			cron: string;
			functionPath?: string;
			enabled?: boolean;
	  }
	| {
			type: "storage_object_created";
			name: string;
			functionSlug: string;
			bucketName: string;
			prefix?: string;
			functionPath?: string;
			enabled?: boolean;
	  };

export type UpdateTriggerInput =
	| {
			type: "schedule";
			name?: string;
			functionSlug?: string;
			cron?: string;
			functionPath?: string;
			enabled?: boolean;
	  }
	| {
			type: "storage_object_created";
			name?: string;
			functionSlug?: string;
			bucketName?: string;
			prefix?: string;
			functionPath?: string;
			enabled?: boolean;
	  };

export interface NeonCustomDomainSnapshot {
	domain: string;
	entityType: string;
	entityId: string;
	cnameTarget: string;
}

// ─── Preview: branch-scoped credentials ─────────────────────────────────────

/**
 * Input for {@link NeonApi.createCredential}. Mirrors the Neon API `CreateCredentialRequest`
 * (`POST .../credentials`, `x-stability-level: beta`):
 *
 * - `scopes` — 1–16 capabilities the credential may exercise (derived from the policy's
 *   enabled Preview features, never hand-authored).
 * - `principalType` — `user` (developer/app) or `function` (a deployed function).
 * - `functionId` — required when `principalType === "function"`.
 * - `name` — optional free-form label echoed back on the response.
 */
export interface CreateCredentialInput {
	scopes: CredentialScope[];
	principalType: CredentialPrincipalType;
	functionId?: string;
	name?: string;
}

/**
 * The secret-bearing result of {@link NeonApi.createCredential} — the Neon API
 * `CreateCredentialResponse`. `apiToken` and `s3SecretAccessKey` are returned at
 * issuance and again from {@link NeonApi.revealCredential}. `tokenId` is the
 * `AWS_ACCESS_KEY_ID`. `tokenIdShort` is the public identifier embedded in
 * `apiToken` (`nt_live_<tokenIdShort>_…`).
 */
export interface NeonCredentialSecret {
	tokenId: string;
	tokenIdShort: string;
	name?: string;
	/** Bearer token (`nt_live_…`); returned once. Used for AI Gateway / Functions invoke. */
	apiToken: string;
	/** `nsk_live_…` S3 secret access key. Paired with `tokenId` as `AWS_ACCESS_KEY_ID`. */
	s3SecretAccessKey: string;
	scopes: CredentialScope[];
	branchId: string;
	createdAt: string;
	/** When the credential expires; absent means it never expires. */
	expiresAt?: string;
}

/**
 * Secrets recovered from {@link NeonApi.revealCredential}. Narrower than
 * {@link NeonCredentialSecret}: metadata lives on the list endpoint.
 */
export interface NeonCredentialReveal {
	tokenId: string;
	apiToken: string;
	s3SecretAccessKey: string;
}

/**
 * Secret-free metadata for an issued credential — the Neon API `CredentialMeta` returned by
 * {@link NeonApi.listCredentials}. Never includes `apiToken` / `s3SecretAccessKey`.
 */
export interface NeonCredentialMeta {
	tokenId: string;
	tokenIdShort: string;
	name?: string;
	scopes: CredentialScope[];
	principalType: CredentialPrincipalType;
	functionId?: string;
	branchId?: string;
	createdAt: string;
	lastUsedAt?: string;
	revokedAt?: string;
	expiresAt?: string;
}

/**
 * Parameters accepted by {@link NeonApi.getConnectionUri}. `branchId` and `endpointId`
 * are optional — when omitted, the API uses the project's default branch and that
 * branch's read-write endpoint, respectively.
 */
export interface GetConnectionUriInput {
	branchId?: string;
	endpointId?: string;
	databaseName: string;
	roleName: string;
	/** When `true`, returns the pooled (PgBouncer) URI instead of the direct URI. */
	pooled?: boolean;
}

/**
 * Narrow façade over the Neon management API. `pullConfig`, `pushConfig`, and `fetchEnv`
 * depend on this interface — *not* on `@neondatabase/api-client` directly — which lets us
 * inject a real in-memory fake during tests without resorting to module mocks.
 */
export interface NeonApi {
	listProjects(filter: { orgId?: string }): Promise<NeonProjectSnapshot[]>;
	getProject(projectId: string): Promise<NeonProjectSnapshot>;
	createProject(input: CreateProjectInput): Promise<NeonProjectSnapshot>;
	updateProject(
		projectId: string,
		input: { name?: string; defaultEndpointSettings?: ComputeSettings },
	): Promise<NeonProjectSnapshot>;

	listBranches(projectId: string): Promise<NeonBranchSnapshot[]>;
	createBranch(
		projectId: string,
		input: CreateBranchInput,
	): Promise<{
		branch: NeonBranchSnapshot;
		endpoints: NeonEndpointSnapshot[];
	}>;
	updateBranch(
		projectId: string,
		branchId: string,
		input: UpdateBranchInput,
	): Promise<NeonBranchSnapshot>;

	listEndpoints(projectId: string): Promise<NeonEndpointSnapshot[]>;
	updateEndpoint(
		projectId: string,
		endpointId: string,
		settings: ComputeSettings,
	): Promise<NeonEndpointSnapshot>;

	/** List roles on a branch. Used by {@link fetchEnv} to auto-pick the role when only one exists. */
	listBranchRoles(
		projectId: string,
		branchId: string,
	): Promise<NeonRoleSnapshot[]>;

	/** List databases on a branch. Used by {@link fetchEnv} to auto-pick the database when only one exists. */
	listBranchDatabases(
		projectId: string,
		branchId: string,
	): Promise<NeonDatabaseSnapshot[]>;

	/**
	 * Fetch a Postgres connection URI for the given role + database on a branch.
	 * Returns the same string the Neon Console shows under "Connection Details".
	 */
	getConnectionUri(
		projectId: string,
		input: GetConnectionUriInput,
	): Promise<{ uri: string }>;

	/**
	 * Fetch the Neon Auth integration attached to a specific branch. Returns `null` when
	 * no integration is enabled — used by `fetchEnv` to decide whether the `env.auth`
	 * namespace can be populated.
	 */
	getNeonAuth(
		projectId: string,
		branchId: string,
	): Promise<NeonAuthSnapshot | null>;

	/**
	 * Returns an existing integration unless `requireCreate` protects settings
	 * another deploy configured after the initial read.
	 */
	enableNeonAuth(
		projectId: string,
		branchId: string,
		input?: { databaseName?: string; requireCreate?: boolean },
	): Promise<NeonAuthSnapshot>;

	getNeonAuthSettings?(
		projectId: string,
		branchId: string,
		desired?: AuthConfig,
		knownAppName?: string,
	): Promise<NeonAuthSettingsSnapshot>;

	updateNeonAuthSettings?(
		projectId: string,
		branchId: string,
		mutation: AuthMutation,
		desired: AuthConfig,
		current?: NeonAuthSettingsSnapshot,
	): Promise<void>;

	/**
	 * Fetch the Neon Data API integration attached to a specific branch + database.
	 * Returns `null` when no integration is enabled — used by `fetchEnv` to decide
	 * whether the `env.dataApi` namespace can be populated.
	 */
	getNeonDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<NeonDataApiSnapshot | null>;

	/**
	 * Enable the Neon Data API integration on a specific branch + database. Idempotent:
	 * if an integration is already enabled, the existing snapshot is returned unchanged.
	 * Used by `pushConfig` to honour branch policy `dataApi: {}` / `dataApi: { … }`. The
	 * optional {@link EnableDataApiInput} carries the create-time auth wiring + initial
	 * settings; omit it for an all-defaults, Neon-Auth integration.
	 */
	enableProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		input?: EnableDataApiInput,
	): Promise<NeonDataApiSnapshot>;

	/**
	 * Update the runtime {@link DataApiSettings} of an already-enabled Data API integration
	 * (the Neon API `PATCH .../data-api/{db}`; always refreshes the schema cache). Only
	 * `settings` are mutable post-create — the auth provider / JWKS wiring is fixed at
	 * enable time. Used by `pushConfig` to reconcile settings drift under `updateExisting`.
	 */
	updateProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		settings: DataApiSettings,
	): Promise<NeonDataApiSnapshot>;

	deleteProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<void>;

	// ─── Realtime ──────────────────────────────────────────────────────────────

	/** Read the branch's Realtime enablement and options. */
	getProjectBranchRealtime?(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSnapshot>;

	/** Read the shared secret used by application backends to issue Realtime tokens. */
	getProjectBranchRealtimeSecret?(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSecret>;

	/** Enable Realtime, or update its options when it is already enabled. */
	enableProjectBranchRealtime?(
		projectId: string,
		branchId: string,
		input?: ConfigureRealtimeInput,
	): Promise<void>;

	/** Disable Realtime and discard its shared secret. */
	disableProjectBranchRealtime?(
		projectId: string,
		branchId: string,
	): Promise<void>;

	// ─── Postgres extensions ───────────────────────────────────────────────────
	//
	// Neon's management API has no extension routes, so these run SQL on the branch's
	// read-write compute as the database owner, which wakes a suspended compute.

	/** The extensions among `names` that the database can install, with installed versions. */
	listDatabaseExtensions?(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<NeonExtensionSnapshot[]>;

	/** `CREATE EXTENSION IF NOT EXISTS … CASCADE` for each name, in one transaction. */
	createDatabaseExtensions?(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<void>;

	/**
	 * `DROP EXTENSION IF EXISTS …` for each name, in one transaction. Postgres refuses the
	 * drop while other objects depend on an extension.
	 */
	dropDatabaseExtensions?(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<void>;

	// ─── Preview: buckets ──────────────────────────────────────────────────────

	/** List branchable object-storage buckets visible on a branch. */
	listBranchBuckets(
		projectId: string,
		branchId: string,
	): Promise<NeonBucketSnapshot[]>;

	/** Create a bucket on a branch. Used by `pushConfig` to honour `preview.buckets`. */
	createBranchBucket(
		projectId: string,
		branchId: string,
		input: CreateBucketInput,
	): Promise<NeonBucketSnapshot>;

	/** Delete a bucket from a branch. */
	deleteBranchBucket(
		projectId: string,
		branchId: string,
		bucketName: string,
	): Promise<void>;

	/**
	 * Fetch the branch's S3-compatible object-storage connection details (endpoint, region,
	 * path-style). Returns `null` when storage is not enabled for the branch (the API's 404
	 * `BranchStorageNotEnabled`). Used by `fetchEnv` to populate the `AWS_*` storage env
	 * alongside the minted credential's access keys.
	 */
	getProjectBranchStorage(
		projectId: string,
		branchId: string,
	): Promise<NeonBranchStorageSnapshot | null>;

	// ─── Preview: functions ────────────────────────────────────────────────────

	/** List functions on a branch. */
	listBranchFunctions(
		projectId: string,
		branchId: string,
	): Promise<NeonFunctionSnapshot[]>;

	/** Delete a function (by slug) from a branch. */
	deleteBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
	): Promise<void>;

	/**
	 * Deploy a built bundle to a function, creating the function if it does not yet exist —
	 * Neon has no separate create endpoint, so the first deployment to a slug creates the
	 * function. The newest deployment becomes active. The `bundle` is built (esbuild + zip)
	 * by the caller and passed in as bytes.
	 */
	deployBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
		input: DeployFunctionInput,
	): Promise<NeonFunctionDeploymentSnapshot>;

	/**
	 * Read one function, including {@link NeonFunctionSnapshot.currentDeployment}.
	 * Optional so a pre-feature adapter still type-checks. Apply polls it until every
	 * deployment it submitted reports `completed` or `failed`, so an implementation must
	 * fill in `currentDeployment`; without the method, apply warns and does not wait.
	 */
	getBranchFunction?(
		projectId: string,
		branchId: string,
		slug: string,
	): Promise<NeonFunctionSnapshot>;

	/**
	 * Load the function at `invocationUrl` without calling its handler. Neon reports a
	 * deployment as `completed` once it is built, and changes that to `failed` later when
	 * the code can't load, so apply asks for this first. Optional so a pre-feature adapter
	 * still type-checks; without it, apply warns that it did not check.
	 */
	checkBranchFunctionLoad?(invocationUrl: string): Promise<FunctionLoad>;

	/**
	 * Set a function's display name. A deployment carries no name, so the first one names
	 * the function after its slug. Optional so a pre-feature adapter still type-checks;
	 * without it, apply deploys and warns when the listed name differs from neon.ts.
	 */
	updateBranchFunction?(
		projectId: string,
		branchId: string,
		slug: string,
		input: { name: string },
	): Promise<NeonFunctionSnapshot>;

	listBranchTriggers(
		projectId: string,
		branchId: string,
	): Promise<NeonTriggerSnapshot[]>;

	createBranchTrigger(
		projectId: string,
		branchId: string,
		input: CreateTriggerInput,
	): Promise<NeonTriggerSnapshot>;

	updateBranchTrigger(
		projectId: string,
		branchId: string,
		triggerId: string,
		input: UpdateTriggerInput,
	): Promise<NeonTriggerSnapshot>;

	deleteBranchTrigger(
		projectId: string,
		branchId: string,
		triggerId: string,
	): Promise<void>;

	/**
	 * List custom domains on a branch. Optional so a pre-feature `NeonApi` still
	 * type-checks; `pushConfig` requires the method only when the policy declares
	 * domains.
	 */
	listBranchCustomDomains?(
		projectId: string,
		branchId: string,
	): Promise<NeonCustomDomainSnapshot[]>;

	registerBranchCustomDomain?(
		projectId: string,
		branchId: string,
		input: { domain: string; functionSlug: string },
	): Promise<NeonCustomDomainSnapshot>;

	deleteBranchCustomDomain?(
		projectId: string,
		branchId: string,
		domain: string,
	): Promise<void>;

	// ─── Preview: AI Gateway ───────────────────────────────────────────────────
	//
	// The AI Gateway is always available on a branch (credential-gated, not per-branch
	// provisioned): there is no control-plane enable/disable/status route. Declaring
	// `preview.aiGateway` in a policy therefore provisions nothing — it only adds the
	// `ai_gateway:invoke` scope to the branch credential and surfaces the gateway env vars
	// (`NEON_AI_GATEWAY_*`) on `fetchEnv` / `env pull`. So this interface
	// intentionally exposes no AI Gateway methods.

	// ─── Preview: branch-scoped credentials ──────────────────────────────────

	/**
	 * Mint a new scoped service credential on a branch (`POST .../credentials`).
	 * Prefer {@link NeonApi.revealCredential} on the platform defaults when they
	 * already cover the needed scopes.
	 */
	createCredential(
		projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): Promise<NeonCredentialSecret>;

	/**
	 * List the secret-free metadata for credentials issued on a branch
	 * (`GET .../credentials`). Used to report issued credentials (e.g. `config status`)
	 * and to verify a persisted credential still exists / isn't revoked.
	 */
	listCredentials(
		projectId: string,
		branchId: string,
	): Promise<NeonCredentialMeta[]>;

	/**
	 * Recover `apiToken` and `s3SecretAccessKey` for an existing credential
	 * (`POST .../credentials/{tokenId}/reveal`).
	 */
	revealCredential(
		projectId: string,
		branchId: string,
		tokenId: string,
	): Promise<NeonCredentialReveal>;

	/**
	 * Revoke (soft-delete) a credential by its `tokenId` (`DELETE .../credentials/{id}`).
	 * Idempotent.
	 */
	revokeCredential(
		projectId: string,
		branchId: string,
		tokenId: string,
	): Promise<void>;
}
