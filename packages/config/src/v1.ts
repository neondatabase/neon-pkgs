/**
 * `@neon/config/v1` — the v1 public API for Config-as-Code on Neon.
 *
 * Usage in `neon.ts`:
 * ```ts
 * import { defineConfig } from "@neon/config/v1";
 *
 * export default defineConfig({
 *   // Static: what *exists* on every branch (drives the typed env).
 *   auth: true,
 *   // Dynamic: per-branch tuning only — cannot add/remove services.
 *   branch: (branch) => ({
 *     protected: branch.name === "main",
 *     ...(branch.name === "main" ? {} : { parent: "main", ttl: "7d" }),
 *   }),
 * });
 * ```
 *
 * This is the **authoring** surface — `defineConfig`, types, schemas, the pure diff engine,
 * and the Neon API adapter. It is intentionally free of heavy/native dependencies so that
 * importing it from `neon.ts` stays cheap and bundler-safe.
 *
 * The imperative operations (`inspect` / `plan` / `apply`, `pushConfig` / `pullConfig`) and
 * function bundling/deploy live in **`@neon/config-runtime`**, which depends on this
 * package and pulls in `esbuild`. Import that from your CLI / CI, not from `neon.ts`:
 * ```ts
 * import config from "../neon";
 * import { inspect, plan, apply } from "@neon/config-runtime/v1";
 * ```
 *
 * Surface guidelines:
 * - Top-level: `defineConfig` / `resolveConfig`, the pure `diffConfig` engine, the
 *   `createRealNeonApi` adapter + `NeonApi` types, the config loader, the `PlatformError`
 *   base class + `ErrorCode` enum, and the config types used in `neon.ts`.
 * - `errors` namespace: specific `PlatformError` subclasses (`ConfigLoadError`,
 *   `PushConflictError`, …).
 * - `schemas` namespace: the zod schemas underlying `defineConfig`.
 */

import {
	ConfigLoadError,
	ConfigValidationError,
	ErrorCode,
	isPartialBranchCreateError,
	isPlatformError,
	MissingContextError,
	PartialBranchCreateError,
	PlatformError,
	PushAbortedError,
	PushConflictError,
} from "./lib/errors.js";
import {
	authConfigSchema,
	authInputSchema,
	branchTuningSchema,
	bucketDefSchema,
	computeSettingsSchema,
	configInputSchema,
	dataApiConfigSchema,
	dataApiInputSchema,
	dataApiSettingsSchema,
	experimentalInputSchema,
	functionDefSchema,
	functionsRecordSchema,
	functionTuningSchema,
	hooksSchema,
	postgresConfigSchema,
	previewInputSchema,
	realtimeConfigSchema,
	realtimeInputSchema,
	serviceToggleInputSchema,
	serviceToggleSchema,
} from "./lib/schema.js";

/**
 * Specific `PlatformError` subclasses, grouped for `instanceof` / structured access.
 * Also available as top-level exports.
 */
export const errors = {
	ConfigLoadError,
	ConfigValidationError,
	ErrorCode,
	isPartialBranchCreateError,
	isPlatformError,
	MissingContextError,
	PartialBranchCreateError,
	PlatformError,
	PushAbortedError,
	PushConflictError,
} as const;

/** The zod schemas underlying `defineConfig`, grouped under product-friendly names. */
export const schemas = {
	auth: authConfigSchema,
	authInput: authInputSchema,
	config: configInputSchema,
	branchTuning: branchTuningSchema,
	bucket: bucketDefSchema,
	computeSettings: computeSettingsSchema,
	dataApi: dataApiConfigSchema,
	dataApiInput: dataApiInputSchema,
	dataApiSettings: dataApiSettingsSchema,
	experimental: experimentalInputSchema,
	function: functionDefSchema,
	functionTuning: functionTuningSchema,
	functions: functionsRecordSchema,
	hooks: hooksSchema,
	postgres: postgresConfigSchema,
	preview: previewInputSchema,
	realtime: realtimeConfigSchema,
	realtimeInput: realtimeInputSchema,
	service: serviceToggleSchema,
	serviceInput: serviceToggleInputSchema,
} as const;

// ─── Lower-level adapters ──────────────────────────────────────────────────────
export { createNeonApiFromOptions } from "./lib/auth.js";
export {
	type AuthMutation,
	assertAuthCredentials,
	authUpdates,
	type NeonAuthSettingsSnapshot,
} from "./lib/auth-settings.js";
export {
	authoredAiGateway,
	authoredBuckets,
	authoredFunctions,
	deprecatedPreviewAuthoring,
	previewGaWarningForConfig,
	previewGaWarningMessage,
} from "./lib/authored-services.js";
// ─── Credentials (pure scope derivation; Preview) ─────────────────────────────
export type { CredentialFeatureFlags } from "./lib/credentials.js";
export {
	credentialScopesSatisfied,
	deriveCredentialScopes,
} from "./lib/credentials.js";
export {
	defineConfig,
	resolveConfig,
	resolveEnvFiles,
} from "./lib/define-config.js";
// ─── Diff engine (pure; consumed by @neon/config-runtime) ─────────────
export type {
	DiffOptions,
	DiffResult,
	PlanStep,
	RemotePreviewState,
	RemoteSearchState,
	RemoteServiceState,
	RemoteState,
	TriggerFieldChange,
} from "./lib/diff.js";
export { diffConfig, LAKEBASE_SEARCH_EXTENSIONS } from "./lib/diff.js";
// ─── Errors ────────────────────────────────────────────────────────────────────
export {
	ConfigLoadError,
	ConfigValidationError,
	ErrorCode,
	isPartialBranchCreateError,
	isPlatformError,
	MissingContextError,
	PartialBranchCreateError,
	PlatformError,
	PushAbortedError,
	PushConflictError,
} from "./lib/errors.js";
// ─── External packages (pure; also for a custom FunctionBundler) ──────────────
export {
	externalPackageRoot,
	packagesToStage,
} from "./lib/external-packages.js";
export type {
	FunctionArchiveEntry,
	FunctionSourceEntry,
} from "./lib/function-entries.js";
export {
	DEFAULT_PYTHON_ENTRYPOINT,
	FUNCTION_ARCHIVE_ENTRIES,
	FUNCTION_SOURCE_ENTRIES,
	isFunctionArchiveEntry,
	pickFunctionSourceEntry,
} from "./lib/function-entries.js";
// ─── Declared function env (pure; consumed by @neon/config-runtime, @neon/env, neon) ─
export type {
	FunctionEnvTarget,
	ResolvedFunctionEnv,
} from "./lib/function-env.js";
export {
	assertFunctionEnv,
	missingFunctionEnv,
	resolveFunctionEnv,
	splitFunctionEnv,
} from "./lib/function-env.js";
export type { FunctionLoad } from "./lib/function-load.js";
export { checkFunctionLoad } from "./lib/function-load.js";
export type { LoadConfigOptions, LoadedConfig } from "./lib/loader.js";
export { loadConfigFromFile } from "./lib/loader.js";
// ─── NeonApi types (needed by callers implementing their own adapters) ────────
export type {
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
	NeonScheduleTriggerSnapshot,
	NeonStorageObjectCreatedTriggerSnapshot,
	NeonTriggerSnapshot,
	UpdateBranchInput,
	UpdateTriggerInput,
} from "./lib/neon-api.js";
export { createRealNeonApi } from "./lib/neon-api-real.js";
export type {
	AppliedChange,
	AuthConfig,
	AuthCredentials,
	AuthInput,
	AuthMcpConfig,
	AuthOAuthProviderConfig,
	AuthPlugins,
	AuthWebhookEvent,
	BranchTarget,
	BranchTuning,
	BranchTuningFn,
	BucketAccessLevel,
	BucketDef,
	CheckoutAfterContext,
	CheckoutBeforeContext,
	CheckoutBeforeResult,
	CheckoutEvent,
	CheckoutHooks,
	ComputeSettings,
	ComputeUnit,
	Config,
	ConflictReport,
	CreateAfterContext,
	CreateBeforeContext,
	CreateHooks,
	CredentialPrincipalType,
	CredentialScope,
	DataApiAuthProvider,
	DataApiConfig,
	DataApiExternalAuthConfig,
	DataApiInput,
	DataApiNeonAuthConfig,
	DataApiSettings,
	DeployAfterContext,
	DeployBeforeContext,
	DeployEvent,
	DeployHooks,
	DurationString,
	DurationUnit,
	EnvFilesFn,
	ExperimentalInput,
	ExternalPackageDef,
	ExternalPackageEntry,
	FunctionBundle,
	FunctionBundler,
	FunctionBundlerInput,
	FunctionDef,
	FunctionDevConfig,
	FunctionEnvValue,
	FunctionEnvVar,
	FunctionRuntime,
	FunctionScheduleTriggerDef,
	FunctionStorageObjectCreatedTriggerDef,
	FunctionTriggerDef,
	FunctionTuning,
	GitContext,
	Hook,
	HookBranch,
	HookEnv,
	Hooks,
	NodeFunctionDef,
	PostgresConfig,
	PreviewInput,
	PreviewTuning,
	PushResult,
	PythonFunctionDef,
	RealtimeAllowedOriginsFn,
	RealtimeConfig,
	RealtimeConfigInput,
	RealtimeInput,
	ResolvedBranchConfig,
	ResolvedBucketConfig,
	ResolvedDataApiConfig,
	ResolvedExternalPackage,
	ResolvedFunctionConfig,
	ResolvedFunctionScheduleTrigger,
	ResolvedFunctionStorageObjectCreatedTrigger,
	ResolvedFunctionTrigger,
	ResolvedPreviewConfig,
	ServiceEnabled,
	ServiceToggle,
	ServiceToggleInput,
	ShellHook,
} from "./lib/types.js";
// ─── Config types (used in neon.ts and in operation return values) ────────────
export { DATA_API_AUTH_PROVIDERS } from "./lib/types.js";
