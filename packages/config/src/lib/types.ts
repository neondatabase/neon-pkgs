/**
 * Every compute size in the Console size table
 * (https://neon.com/docs/manage/endpoints#compute-size-and-autoscaling-configuration).
 * Plan availability is enforced by the API, not this list.
 */
export const COMPUTE_UNITS = [
	0.25, 0.5, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20,
	22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56,
] as const;

export type ComputeUnit = (typeof COMPUTE_UNITS)[number];

/** Time units accepted in a {@link DurationString}: seconds, minutes, hours, days, weeks. */
export type DurationUnit = "s" | "m" | "h" | "d" | "w";

/**
 * A Neon duration string: a positive integer **followed by a unit** — `s` (seconds),
 * `m` (minutes), `h` (hours), `d` (days), or `w` (weeks). Used by
 * {@link ComputeSettings.suspendTimeout} and {@link BranchTuning.ttl}.
 *
 * A **unit is required**: a bare numeric string like `"7"` is rejected at the type level. To
 * express a raw number of seconds, pass a `number` (`300`) — not a string (`"300"`). This
 * removes the old ambiguity where `"7"` silently meant 7 *seconds* instead of, say, `"7d"`.
 *
 * @example "5m"  // 5 minutes
 * @example "1h"  // 1 hour
 * @example "7d"  // 7 days
 */
export type DurationString = `${number}${DurationUnit}`;

/**
 * Autocomplete suggestions for {@link ComputeSettings.suspendTimeout}. Every value sits inside
 * the Neon API's allowed scale-to-zero band: **60s–604800s** (1 minute – 1 week). This is *not*
 * a closed set — the field also accepts any other {@link DurationString} or a `number` of
 * seconds; out-of-range values type-check but are rejected at apply time.
 */
type SuspendTimeoutSuggestion =
	| "1m"
	| "5m"
	| "15m"
	| "30m"
	| "1h"
	| "6h"
	| "12h"
	| "1d"
	| "7d";

/**
 * Autocomplete suggestions for {@link BranchTuning.ttl}. Every value sits within the Neon API's
 * branch-expiration limit (**max 30 days** from creation; the Console's own presets are 1h / 1d
 * / 7d). This is *not* a closed set — the field also accepts any other {@link DurationString} or
 * a `number` of seconds; values over 30 days are rejected at apply time.
 */
type TtlSuggestion = "1h" | "6h" | "12h" | "1d" | "3d" | "7d" | "14d" | "30d";

/**
 * Compose a field's duration type: its curated autocomplete `Suggestions` plus the open
 * `DurationString` template (so any `<integer><unit>` string still type-checks) and a `number`
 * of seconds. Intersecting the template arm with `NonNullable<unknown>` stops TypeScript from
 * collapsing the literal suggestions into the template, which is what preserves the autocomplete.
 */
type DurationField<Suggestions extends DurationString> =
	| Suggestions
	| (DurationString & NonNullable<unknown>)
	| number;

/**
 * Compute settings applied to the read/write endpoint of a branch.
 *
 * Mirrors the subset of {@link https://api-docs.neon.tech/reference/getting-started-with-neon-api Neon endpoint}
 * fields that we expose as IaC primitives. Anything left undefined falls back to the project's
 * `default_endpoint_settings` (which themselves fall back to Neon defaults).
 */
export interface ComputeSettings {
	/**
	 * Minimum number of Compute Units. Set to 0.25 for true scale-to-zero.
	 *
	 * Sizes above 16 CU are fixed-size only: if this is set with a different
	 * {@link ComputeSettings.autoscalingLimitMaxCu}, both bounds must be ≤ 16 and
	 * `max - min` cannot exceed 8 CU. A single bound is checked against the catalog
	 * only — the other bound comes from the project's default endpoint settings, so
	 * the API is the arbiter of the resolved pair.
	 *
	 * @example 0.25  // scale-to-zero
	 * @example 1     // always-on with 1 CU minimum
	 * @example 4
	 */
	autoscalingLimitMinCu?: ComputeUnit;
	/**
	 * Maximum number of Compute Units for autoscaling, or the fixed size when equal
	 * to {@link ComputeSettings.autoscalingLimitMinCu}.
	 *
	 * @example 2
	 * @example 12
	 * @example 56  // fixed-size; pair with the same min
	 */
	autoscalingLimitMaxCu?: ComputeUnit;
	/**
	 * How long an idle compute waits before suspending (Neon's scale-to-zero). Accepts a
	 * {@link DurationString} (autocompletes common values), a number of seconds, or `false`.
	 *
	 * - `false` — never suspend (always-on compute)
	 * - {@link DurationString} — e.g. `"5m"`; autocompletes the in-range values `"1m"`, `"5m"`,
	 *   `"15m"`, `"30m"`, `"1h"`, `"6h"`, `"12h"`, `"1d"`, `"7d"`, and accepts any other
	 *   `<integer><unit>` (units: `s`, `m`, `h`, `d`, `w`). A **unit is required** — for raw
	 *   seconds pass a `number`, not a string.
	 * - `number` — custom timeout in **seconds**, must be in `60`–`604800` (1 minute to 1 week)
	 * - `undefined` — use the Neon default (currently 300s / 5 minutes)
	 *
	 * Whichever form you use, the resolved timeout must fall in `60`–`604800` seconds (the Neon
	 * API limit); the suggestions are all within that band, anything else is checked at apply.
	 *
	 * @example false  // never suspend (always-on)
	 * @example "5m"   // suspend after 5 minutes idle
	 * @example "1h"   // suspend after 1 hour idle
	 * @example 300    // 5 minutes, expressed in seconds
	 */
	suspendTimeout?: false | DurationField<SuspendTimeoutSuggestion>;
}

/**
 * Read-only descriptor of the branch a {@link Config} policy is being evaluated for — the
 * `branch` argument passed to your `defineConfig({ branch: (branch) => … })` closure. It describes
 * **which** branch this invocation decides for; it is not a live branch handle and must not
 * be mutated. Switch on its fields and return the desired {@link BranchConfig}.
 */
export interface BranchTarget {
	/** Branch name being evaluated. For `branch dev`, this is the generated branch name. */
	name: string;
	/** Neon branch id when the branch already exists. Undefined during pre-create eval. */
	id?: string;
	/** Whether this branch already exists on Neon. */
	exists: boolean;
	/** Parent branch id from Neon when known. */
	parentId?: string;
	/** Whether Neon marks this branch as the project default. */
	isDefault?: boolean;
	/** Whether Neon currently marks this branch protected. */
	isProtected?: boolean;
	/** Current expiration timestamp from Neon, when set. */
	expiresAt?: string;
}

/**
 * Object form of a branch-scoped service toggle. `{}` or `{ enabled: true }` enables it;
 * `{ enabled: false }` opts out. Used as the object half of {@link ServiceToggleInput}.
 */
export interface ServiceToggle {
	/** Defaults to `true` when the service namespace is present. Set `false` to opt out. */
	enabled?: boolean;
}

/**
 * How a branch-scoped service (Neon Auth, Data API, AI Gateway) is toggled in a policy.
 *
 * - `true` / `{}` / `{ enabled: true }` — enabled.
 * - `false` / `{ enabled: false }` — disabled.
 * - omitted (`undefined`) — not part of the policy at all.
 *
 * These toggles are **static** (they live in the top-level `defineConfig({ … })` object,
 * not in the per-branch `branch` closure) so the secret set they imply can be derived at
 * the type level — that's what makes `NeonEnv<typeof config>` exact.
 */
export type ServiceToggleInput = boolean | ServiceToggle;

export interface AuthCredentials extends ServiceToggle {
	clientId: string | undefined;
	/** For Apple, supply the PEM contents of the .p8 private key. Neon creates the JWT. Pass `--update-existing` for secret-only rotation because Neon masks the stored value. */
	clientSecret: string | undefined;
}

type SocialProvider<Credentials extends AuthCredentials = AuthCredentials> =
	| Credentials
	| { enabled: false };

export interface AuthOAuthProviderConfig extends ServiceToggle {
	loginPage?: string;
	consentPage?: string;
	resources?: readonly string[];
}

export interface AuthMcpConfig extends AuthOAuthProviderConfig {
	resource: string;
	allowDynamicClientRegistration?: boolean;
}

export type AuthPlugins = {
	emailOTP?: {
		/** Use a one-time code for email verification (true) or a link (false). */
		overrideDefaultEmailVerification: boolean;
	};
	magicLink?:
		| boolean
		| {
				enabled?: boolean;
				/** Seconds, 300 to 86400 in multiples of 60. */
				expiresIn?: number;
				disableSignUp?: boolean;
		  };
	phoneNumber?:
		| boolean
		| {
				enabled?: boolean;
				/** Seconds, 60 to 600. */
				expiresIn?: number;
		  };
	organization?:
		| boolean
		| {
				enabled?: boolean;
				organizationLimit?: number;
				membershipLimit?: number;
				creatorRole?: "admin" | "owner";
				sendInvitationEmail?: boolean;
		  };
} & (
	| {
			oauthProvider?: boolean | AuthOAuthProviderConfig;
			mcp?: never;
			cimd?: never;
	  }
	| {
			oauthProvider?: never;
			mcp: AuthMcpConfig;
			cimd?: boolean;
	  }
);

export interface AuthConfig extends ServiceToggle {
	appName?: string;
	allowLocalhost?: boolean;
	/** Complete list of trusted origins. Omit to preserve the current list. */
	trustedOrigins?: readonly string[];
	logsExport?: boolean;
	emailAndPassword?: {
		enabled?: boolean;
		requireEmailVerification?: boolean;
		disableSignUp?: boolean;
		revokeSessionsOnPasswordReset?: boolean;
	};
	emailVerification?: {
		sendOnSignUp?: boolean;
		sendOnSignIn?: boolean;
		autoSignInAfterVerification?: boolean;
	};
	/** Set a provider to `{ enabled: false }` to remove it. */
	socialProviders?: {
		/** `true` uses Neon's shared Google credentials. */
		google?: true | SocialProvider;
		github?: SocialProvider;
		discord?: SocialProvider;
		vercel?: SocialProvider;
		microsoft?: SocialProvider<
			AuthCredentials & { tenantId?: string | undefined }
		>;
		apple?: SocialProvider<
			AuthCredentials & {
				teamId: string | undefined;
				keyId: string | undefined;
			}
		>;
	};
	emailProvider?:
		| "shared"
		| {
				host: string | undefined;
				port: number;
				username: string | undefined;
				password: string | undefined;
				senderEmail: string;
				senderName?: string;
		  };
	plugins?: AuthPlugins;
	webhooks?:
		| false
		| {
				url: string;
				events?: readonly AuthWebhookEvent[];
				timeoutSeconds?: number;
		  };
}

export const AUTH_WEBHOOK_EVENTS = [
	"user.before_create",
	"user.created",
	"send.otp",
	"send.magic_link",
	"organization.invitation.created",
	"organization.invitation.accepted",
	"phone_number.verified",
] as const;
export type AuthWebhookEvent = (typeof AUTH_WEBHOOK_EVENTS)[number];
export type AuthInput = boolean | AuthConfig;

/**
 * Realtime settings for a branch. The object's presence enables Realtime; omit
 * `allowedOrigins` to leave the inherited/current allowlist unchanged.
 */
export interface RealtimeConfig {
	/** Browser origins allowed to connect. `[]` or `["*"]` allows every origin. */
	allowedOrigins?: readonly string[];
}

/** Signature of the function form of {@link RealtimeConfigInput.allowedOrigins}. */
export type RealtimeAllowedOriginsFn = (
	branch: BranchTarget,
) => readonly string[];

/** {@link RealtimeConfig} as written in a policy, where the list can depend on the branch. */
export interface RealtimeConfigInput {
	/**
	 * Browser origins allowed to connect, or a function of the branch that returns them.
	 * `[]` or `["*"]` allows every origin.
	 *
	 * The function receives the same {@link BranchTarget} as `branch`. It must return a list
	 * for every branch and can't be async. It runs when the policy is planned, applied, or
	 * used to create a branch, possibly more than once.
	 *
	 * @example (branch) => branch.isDefault ? ["https://app.example.com"] : ["*"]
	 */
	allowedOrigins?: readonly string[] | RealtimeAllowedOriginsFn;
}

/**
 * How Realtime is managed by a policy.
 *
 * - `true` — enable Realtime without changing allowed origins.
 * - `{ allowedOrigins?: [...] | (branch) => [...] }` — enable Realtime and optionally
 *   configure origins.
 * - `false` — disable Realtime.
 * - omitted (`undefined`) — leave Realtime unmanaged.
 */
export type RealtimeInput = boolean | RealtimeConfigInput;

/**
 * Resolve a **static** service toggle (`true` / `false` / `{ enabled?: boolean }` / object /
 * `undefined`) to a type-level boolean. The tuple wrapping (`[T] extends […]`) disables
 * distribution so a union/`undefined` is judged as a single unit:
 *
 * - `false` / `{ enabled: false }` / `undefined` → `false`
 * - `true` / `{ enabled: true }` / any other object (`{}`, `{ enabled?: boolean }`) → `true`
 *   (a present toggle defaults to enabled)
 * - the bare `boolean | … | undefined` (no literal info) → `false`
 *
 * Shared by the {@link Config} static cross-field checks and the `@neon/env`
 * `NeonEnv` namespace derivation, so both read "is this service on?" identically.
 */
export type ServiceEnabled<T> = [T] extends [false]
	? false
	: [T] extends [{ enabled: false }]
		? false
		: [T] extends [undefined]
			? false
			: [T] extends [true]
				? true
				: [T] extends [{ enabled: true }]
					? true
					: [T] extends [object]
						? true
						: false;

export interface PostgresConfig {
	computeSettings?: ComputeSettings;
}

/**
 * Authentication providers a Data API integration can verify JWTs against, as written in
 * `neon.ts`. Friendly authoring values (mapped to the Neon API's `neon_auth` / `external`
 * at the API boundary):
 *
 * - `"neon"` — verify tokens minted by **Neon Auth** on the same branch. Neon supplies the
 *   JWKS URL / provider wiring for you, so the `jwksUrl` / `providerName` / `jwtAudience`
 *   fields are forbidden (a type error) on this variant — and the policy must also enable
 *   top-level `auth` (Neon Auth) so the tokens exist.
 * - `"external"` — verify tokens from a third-party IdP (Clerk, Stytch, Auth0, …). You
 *   provide `jwksUrl` (and optionally `providerName` / `jwtAudience`).
 */
export const DATA_API_AUTH_PROVIDERS = ["neon", "external"] as const;
export type DataApiAuthProvider = (typeof DATA_API_AUTH_PROVIDERS)[number];

/**
 * Reusable runtime settings for a Data API integration (the Neon API `DataAPISettings`,
 * camelCased to match the rest of `neon.ts`). Every field is optional; omitted fields keep
 * the Neon defaults shown below. These are the **only** Data API fields that can change on
 * an already-enabled integration — drift here is reconciled as an *update* (requires
 * `updateExisting` / `--update-existing`); the create-only auth wiring above cannot.
 */
export interface DataApiSettings {
	/** Enable the aggregates feature (`db_aggregates_enabled`). Default `true`. */
	dbAggregatesEnabled?: boolean;
	/** Database role used for anonymous requests (`db_anon_role`). Default `"anonymous"`. */
	dbAnonRole?: string;
	/** Extra schemas appended to the search path (`db_extra_search_path`). */
	dbExtraSearchPath?: string;
	/** Maximum rows returned in a single request (`db_max_rows`). */
	dbMaxRows?: number;
	/** Schemas exposed via the API (`db_schemas`). Default `["public"]`. */
	dbSchemas?: string[];
	/** JSON path to the database role in the JWT (`jwt_role_claim_key`). Default `"$.role"`. */
	jwtRoleClaimKey?: string;
	/** Maximum lifetime of the JWT cache, in seconds (`jwt_cache_max_lifetime`). */
	jwtCacheMaxLifetime?: number;
	/** OpenAPI spec mode (`openapi_mode`). Default `"disabled"`. */
	openapiMode?: "ignore-privileges" | "disabled";
	/** CORS allowed origins (`server_cors_allowed_origins`). */
	serverCorsAllowedOrigins?: string;
	/** Emit server-timing headers (`server_timing_enabled`). */
	serverTimingEnabled?: boolean;
}

/** Fields shared by every {@link DataApiConfig} variant. */
interface DataApiConfigBase {
	/** Defaults to `true` when the `dataApi` namespace is present. `false` disables and apply deletes. */
	enabled?: boolean;
	/** Reusable runtime settings. Drift here is reconciled as an update. */
	settings?: DataApiSettings;
}

/**
 * Data API verified by **Neon Auth** (`authProvider: "neon"`, the default). The external
 * IdP fields are statically forbidden (`?: never`) because Neon supplies them; declaring any
 * of them is a type error directing you to `authProvider: "external"`.
 */
export interface DataApiNeonAuthConfig extends DataApiConfigBase {
	authProvider?: "neon";
	/** Forbidden with `authProvider: "neon"` — Neon provides the JWKS URL. */
	jwksUrl?: never;
	/** Forbidden with `authProvider: "neon"` — the provider is Neon Auth. */
	providerName?: never;
	/** Forbidden with `authProvider: "neon"` — Neon manages the audience. */
	jwtAudience?: never;
}

/**
 * Data API verified by an **external** IdP (`authProvider: "external"`). You provide the
 * JWKS URL (and optionally a provider label / expected audience).
 */
export interface DataApiExternalAuthConfig extends DataApiConfigBase {
	authProvider: "external";
	/** URL that publishes the IdP's JWKS (JSON Web Key Set). */
	jwksUrl?: string;
	/** Human label for the IdP (e.g. "Clerk", "Stytch", "Auth0"). */
	providerName?: string;
	/**
	 * Expected `aud` claim. ⚠️ This only **rejects** tokens carrying a *different* audience;
	 * tokens with no `aud` claim are still accepted.
	 */
	jwtAudience?: string;
}

/**
 * Object form of the `dataApi` toggle. A discriminated union on {@link DataApiAuthProvider}:
 * the `"neon"` variant forbids the external-IdP fields, the `"external"` variant allows them.
 */
export type DataApiConfig = DataApiNeonAuthConfig | DataApiExternalAuthConfig;

/**
 * How the Data API is toggled in a policy: a bare boolean (like the other service toggles)
 * or the richer {@link DataApiConfig} object. `true` / `{}` / `{ enabled: true }` enable it
 * with Neon defaults. `false` / `{ enabled: false }` disable it; apply deletes an existing
 * Data API. Omit the field to leave an existing integration alone.
 */
export type DataApiInput = boolean | DataApiConfig;

/**
 * Function runtimes. Mirrors the Neon Functions deploy API `runtime` enum. A function's
 * runtime is fixed for its lifetime: switching between Node and Python means a new function.
 */
export type FunctionRuntime = "nodejs24" | "python314";

/**
 * Local-development settings for a function, used by `neon dev` when it serves every
 * function declared in `neon.ts` (i.e. invoked with no `--source`). Never affects deploy.
 */
export interface FunctionDevConfig {
	/**
	 * Port the local server binds. Bound exactly (and `neon dev` fails loudly if it is taken)
	 * when set; a free port is found automatically when omitted.
	 */
	port?: number;
}

/**
 * The object form of an {@link FunctionDef.externalPackages} entry, for the one case the
 * bare string cannot express: externalizing a package without shipping its files.
 */
export interface ExternalPackageDef {
	/** Package name, optionally with a subpath: `sharp`, `@scope/pkg`, `pkg/sub`. */
	name: string;
	/**
	 * Whether the package's real files ship into the deployed archive next to the bundle.
	 *
	 * Defaults to `true`, which is the state where the import resolves and the function
	 * works. Set it to `false` only for a package the function never reaches: nothing is
	 * shipped for it, so reaching it throws `Cannot find module` at invoke.
	 */
	includeFiles?: boolean;
}

/**
 * One entry of {@link FunctionDef.externalPackages}. A bare string is the common form and
 * ships the package's files; {@link ExternalPackageDef} exists to turn that off.
 */
export type ExternalPackageEntry = string | ExternalPackageDef;

/**
 * An {@link ExternalPackageEntry} with its default applied, as every consumer downstream of
 * `resolveConfig` reads it.
 */
export interface ResolvedExternalPackage {
	/** Package name as declared, subpath included. */
	name: string;
	/** Whether this package's files are staged into the archive. */
	includeFiles: boolean;
}

/** Archive-relative paths. The runtime imports `index.mjs` or `index.js` at the root. */
export type FunctionBundle = Record<string, Uint8Array>;

/** Defined here so policy imports stay free of build-time dependencies. */
export type FunctionBundler = (
	fn: ResolvedFunctionConfig,
) => Promise<FunctionBundle>;

/**
 * `"esbuild"` (default) bundles a file, or a directory from the first of
 * `index.ts`, `index.js`, `index.mjs`. `"none"` ships a prebuilt directory or a
 * single `index.mjs` / `index.js`. An inline {@link FunctionBundler} returns the
 * file map.
 */
export type FunctionBundlerInput = "esbuild" | "none" | FunctionBundler;

/**
 * A Function env variable whose `value` is checked only when a command needs it, so an
 * unset `process.env` read never fails an import of `neon.ts`. An undefined or empty value
 * counts as unset.
 *
 * | `required` | Unset deploying the default branch | Unset deploying another branch | Unset in `neon dev` | `parseEnv` type |
 * | --- | --- | --- | --- | --- |
 * | `true` | fails | fails | fails | `string` |
 * | `"default-branch"` | fails | left out | runs without it | `string \| undefined` |
 * | `false` | left out | left out | runs without it | `string \| undefined` |
 *
 * `"default-branch"` means the project's default branch ({@link BranchTarget.isDefault}); it
 * does not look at branch names or protection.
 *
 * `onUndefined` sets what "left out" means: `"unset"` (the default) removes the variable from
 * the deployment, or from the Function's environment in `neon dev`; `"skip"` leaves the
 * deployed value, or the inherited one, as it is. Use `"skip"` for a value set outside
 * `neon.ts`, such as with `neon functions deploy <slug> --env KEY=VALUE`. Keys that `neon.ts`
 * does not declare are left as they are.
 *
 * `parseEnv` reads the deployed key, not `value`: inside a Function, `value` refers to an
 * environment the deploy has already read.
 *
 * `type` sets how the deployed variable can be read. `"secret"` (the default) is write-only:
 * the Neon API returns only its name. `"config"` is readable: the API returns its value, and
 * `neon functions get <slug> --list-env-variables` prints it. A project without config
 * variables rejects a deploy that declares one. A deployed secret becomes config over two
 * deploys: remove it first, then deploy it with `type: "config"`. A literal string is a secret.
 *
 * @example { value: process.env.STRIPE_SECRET_KEY, required: true }
 * @example { value: process.env.LOG_LEVEL ?? "info", required: true, type: "config" }
 */
export type FunctionEnvVar =
	| {
			value: string | undefined;
			required: boolean;
			onUndefined?: never;
			type?: "secret" | "config";
	  }
	| {
			value: string | undefined;
			required: false | "default-branch";
			onUndefined?: "unset" | "skip";
			type?: "secret" | "config";
	  };

/** One entry of {@link FunctionDef.env}: a literal string or a {@link FunctionEnvVar}. */
export type FunctionEnvValue = string | FunctionEnvVar;

/** What every function has, whatever its runtime. See {@link FunctionDef}. */
interface FunctionDefCommon {
	/** Free-form display name. Defaults to the function's slug. @example "Hello World" */
	name?: string;
	/**
	 * Path to the entry module or source directory, relative to `neon.ts` (or
	 * absolute). For a Node function, a file is the entry; a directory is searched for
	 * `index.ts`, then `index.js`, then `index.mjs`. A JS function value has no source path
	 * for a bundler to resolve. For a Python function, it is the directory holding the
	 * project's `pyproject.toml`.
	 * @example "./functions/hello-world.ts"
	 * @example ".mastra/output"
	 * @example "./api"
	 */
	source: string;
	/**
	 * Environment variables injected into the deployed function, keyed by the var name the
	 * function reads at runtime. The **keys** are static (preserved at the type level so
	 * `parseEnv(config, "<slug>").function.<key>` is typed).
	 *
	 * A value is a literal string or a {@link FunctionEnvVar} declaration. A declaration's
	 * value is checked only when `neon deploy`, `neon dev`, or `parseEnv` needs it, so
	 * importing `neon.ts` never fails on an unset variable.
	 *
	 * A literal string is uploaded as is. An unset `process.env.X` written as a literal
	 * fails validation wherever `neon.ts` is evaluated.
	 * @example { RESEND_API_KEY: { value: process.env.RESEND_API_KEY, required: true }, LOG_LEVEL: "info" }
	 */
	env?: Record<string, FunctionEnvValue>;
	/**
	 * Local-development settings used by `neon dev` when serving every function from
	 * `neon.ts`. Ignored at deploy time. See {@link FunctionDevConfig}.
	 */
	dev?: FunctionDevConfig;
	/**
	 * Customer-owned hostnames that should point at this function.
	 * v1 only supports functions. Hostnames are unique across functions in the resolved
	 * policy. Applied after the function is deployed, on the project's default branch.
	 * Other branches apply a list only when {@link FunctionTuning.customDomains} sets one.
	 * Domains that exist remotely but are omitted here are left alone — delete with
	 * `neon function domains delete`.
	 *
	 * @example ["docs.example.com"]
	 */
	customDomains?: string[];
}

/** A Node function, bundled with esbuild unless {@link bundler} says otherwise. */
export interface NodeFunctionDef extends FunctionDefCommon {
	/**
	 * The function's runtime. Optional: a function without one is a Node function. It can't
	 * change once the function is deployed.
	 */
	runtime?: "nodejs24";
	/**
	 * Ship a dependency's real files into the deployed archive instead of bundling it —
	 * `sharp` and other packages backed by a native binary.
	 *
	 * The deploy-time equivalent of Next.js's `serverExternalPackages`. Every entry is passed
	 * to esbuild's `external`, so the import survives into the bundle instead of being
	 * followed, and the package's own files are shipped beside the bundle so that import
	 * resolves.
	 *
	 * Reach for this when bundling a package is impossible rather than merely undesirable.
	 * The case that comes up is a package backed by a native `.node` binary: the binary is a
	 * compiled object the platform loads from a real path, so no bundler can inline it.
	 * `sharp` is the common one, and it does not even fail at build time — it loads its
	 * binary through `createRequire`, which esbuild does not follow, so it bundles cleanly
	 * and then fails at invoke with "Could not load the sharp module".
	 *
	 * ```ts
	 * externalPackages: ["sharp"]
	 * ```
	 *
	 * Each declared package is installed for the Functions runtime target — **linux-arm64,
	 * glibc** — into a throwaway directory, traced for the files it actually reaches, and
	 * copied into the archive under `node_modules/` with its directory layout preserved. That
	 * layout is load-bearing rather than cosmetic: a `.node` addon locates its sibling shared
	 * libraries relative to its own directory, so a flattened tree fails to load.
	 *
	 * Your own `node_modules` is never read for these files or modified. Its binaries are
	 * built for your machine rather than the deploy target, and a cross-platform install does
	 * not survive your next plain `npm install`, so the target's packages are resolved fresh
	 * on each deploy.
	 *
	 * Requirements, all reported at deploy time rather than at invoke: the package must
	 * publish a linux-arm64 glibc build (`sharp` and most `@napi-rs/*` packages do; anything
	 * compiled from source at install time does not), `npm` must be on `PATH`, and the
	 * archive must stay inside the deploy size limits — native binaries are large.
	 *
	 * ### Excluding a package's files
	 *
	 * `includeFiles: false` externalizes the import without shipping anything, which is the
	 * escape hatch for a package that cannot be staged — no build for the target, or too
	 * large — and that the function never actually reaches:
	 *
	 * ```ts
	 * externalPackages: ["sharp", { name: "canvas", includeFiles: false }]
	 * ```
	 *
	 * **An excluded package is not resolvable at runtime.** Nothing is shipped for it, so it
	 * throws `Cannot find module` if the function reaches it. It unblocks an import that is
	 * never evaluated; it does not make a dependency usable.
	 *
	 * Entries are package names, optionally with a subpath (`pkg`, `@scope/pkg`, `pkg/sub`),
	 * matching esbuild. A relative or absolute path is rejected at validation time: those are
	 * local modules, and a local module that cannot be bundled is a different problem. Files
	 * are staged per package, so a subpath narrows what esbuild leaves unresolved without
	 * narrowing what ships.
	 *
	 * Under `neon dev` the list only keeps the package out of the bundle — nothing is
	 * installed or copied, and it resolves from your own `node_modules` against your host
	 * architecture, which is what you want locally.
	 * @example ["sharp", { name: "canvas", includeFiles: false }]
	 */
	externalPackages?: ExternalPackageEntry[];
	/**
	 * How {@link source} becomes deployable files. Defaults to `"esbuild"`.
	 * `"none"` ships a prebuilt directory or `index.mjs` / `index.js` file.
	 * An inline {@link FunctionBundler} returns the file map used by deploy and
	 * `neon dev`. Inline functions do not round-trip through inspect or pull and
	 * must be re-declared.
	 * @example "none"
	 * @example (fn) => myFrameworkBuild(fn.source)
	 */
	bundler?: FunctionBundlerInput;
	/** Python functions only. */
	entrypoint?: never;
	/** Python functions only. */
	build?: never;
}

/**
 * A Python function: a uv project (a `pyproject.toml` and a `uv.lock`) whose ASGI app is
 * deployed with its dependencies installed for the runtime. Deploys use exactly what is
 * declared here, and never search the project for the app; `neon functions add` looks at
 * the project once and writes it in.
 */
export interface PythonFunctionDef extends FunctionDefCommon {
	/** The function's runtime. It can't change once the function is deployed. */
	runtime: "python314";
	/**
	 * The ASGI app to run, as `module:attr`: a module importable from `source` (or from the
	 * project's installed packages) and a name it defines. Defaults to `"main:app"`, the
	 * `app` in `main.py` (`DEFAULT_PYTHON_ENTRYPOINT`), like a Node function's
	 * `index.ts`.
	 * @default "main:app"
	 * @example "mysite.asgi:application"
	 */
	entrypoint?: string;
	/**
	 * A shell command run before deploying, in a copy of the function's directory, through
	 * `uv run` in the project's environment. Everything it writes into that copy ships with
	 * the function. The copy has no `node_modules`, and a bundle can't hold the symlinks an
	 * install leaves, so a frontend build installs and cleans up itself, as in the second
	 * example.
	 * @example "python manage.py collectstatic --noinput"
	 * @example "npm ci && npm run build && rm -rf node_modules"
	 */
	build?: string;
	/** Node functions only. */
	externalPackages?: never;
	/** Node functions only. */
	bundler?: never;
}

/**
 * Static definition of a Neon Function. Declares that the function
 * **exists** on every branch; its branch-unique slug is the **record key** in
 * `functions` (or deprecated {@link PreviewInput.functions}), so slugs are statically enumerable,
 * cannot duplicate, and the `branch` closure can only tune slugs that are declared here.
 * Memory is fixed by the platform policy for now and is not user-configurable.
 *
 * A function is a Node function ({@link NodeFunctionDef}) or a Python function
 * ({@link PythonFunctionDef}, `runtime: "python314"`). Without a `runtime` it is Node.
 */
export type FunctionDef = NodeFunctionDef | PythonFunctionDef;

/**
 * A trigger that invokes a function. The trigger name is the record key in
 * {@link Config.triggers}. `functionPath` defaults to `/`. Omit `enabled` to create the trigger
 * enabled and leave later changes to `neon triggers enable` / `disable`; set it to have every
 * apply enforce that state.
 *
 * @example { type: "schedule", function: "cron", cron: "0 * * * *" }
 * @example { type: "storage_object_created", function: "ingest", bucket: "assets", prefix: "logos/" }
 */
export type FunctionTriggerDef =
	| FunctionScheduleTriggerDef
	| FunctionStorageObjectCreatedTriggerDef;

/**
 * A cron schedule that invokes a function. `function` is a slug from {@link Config.functions}
 * (or deprecated `preview.functions`). `cron` is a numeric five-field expression in UTC.
 *
 * @example { type: "schedule", function: "cron", cron: "0 * * * *" }
 */
export interface FunctionScheduleTriggerDef {
	type: "schedule";
	function: string;
	cron: string;
	functionPath?: string;
	enabled?: boolean;
}

/**
 * Invokes a function when an object is created in a bucket from {@link Config.buckets}
 * (or deprecated `preview.buckets`). `prefix` is an exact object-key prefix; omit it to
 * match every key in the bucket.
 *
 * @example { type: "storage_object_created", function: "ingest", bucket: "assets", prefix: "logos/" }
 */
export interface FunctionStorageObjectCreatedTriggerDef {
	type: "storage_object_created";
	function: string;
	bucket: string;
	prefix?: string;
	functionPath?: string;
	enabled?: boolean;
}

/**
 * A single capability a branch-scoped service credential may exercise (Preview). A
 * credential is granted a set of these and may only perform the listed actions. Mirrors
 * the Neon API `CredentialScope` enum (`x-stability-level: beta`):
 *
 * - `storage:read` / `storage:write` — object-storage (bucket) access via the S3 key.
 * - `ai_gateway:invoke` — call the AI Gateway with the bearer `api_token`.
 * - `functions:invoke` — invoke Neon Functions with the bearer `api_token`.
 *
 * The set a policy needs is derived from its enabled Preview features (see
 * {@link deriveCredentialScopes}); it is never authored by hand.
 */
export type CredentialScope =
	| "storage:read"
	| "storage:write"
	| "ai_gateway:invoke"
	| "functions:invoke";

/**
 * Who a credential acts as. `user` is the developer/app principal minted for local dev and
 * app bootstrap (`fetchEnv` / `env pull`); `function` is a deployed-function principal
 * (carries a `function_id`). The env tooling only mints `user` credentials today.
 */
export type CredentialPrincipalType = "user" | "function";

/** Anonymous-access level for a branchable object-storage bucket. */
export type BucketAccessLevel = "private" | "public_read";

/**
 * Static definition of a branchable object-storage bucket. The bucket's
 * name is the **record key** in `buckets` (or deprecated {@link PreviewInput.buckets}), so names are statically
 * enumerable and cannot duplicate.
 */
export interface BucketDef {
	/**
	 * Anonymous access level. `private` (default) requires authenticated reads/writes;
	 * `public_read` allows anonymous GetObject/HeadObject.
	 */
	access?: BucketAccessLevel;
}

/** Preview features, plus deprecated homes for services that have graduated to GA. */
export interface PreviewInput {
	/** Enable, configure, or disable Realtime on every branch this policy is applied to. */
	realtime?: RealtimeInput;
	/**
	 * Enable/disable the AI Gateway on the branch (toggle, like auth / dataApi).
	 * @deprecated Use top-level `aiGateway`.
	 */
	aiGateway?: ServiceToggleInput;
	/**
	 * Functions to deploy, keyed by branch-unique slug (`^[a-z0-9]{1,20}$`).
	 * @deprecated Use top-level `functions`.
	 */
	functions?: Record<string, FunctionDef>;
	/**
	 * Object-storage buckets to create, keyed by bucket name.
	 * @deprecated Use top-level `buckets`.
	 */
	buckets?: Record<string, BucketDef>;
}

/**
 * Per-branch deploy tuning for a single function. Returned (per slug) by the `branch`
 * closure. Deliberately **cannot** change the function's existence, source, name, env
 * **keys**, memory or runtime — so the static secret/function set stays sound. `runtime`
 * may only restate the function's own; the custom-domain list may vary per branch.
 */
export interface FunctionTuning {
	/**
	 * The function's runtime. A branch can't change it: when set, it must be the function's
	 * own runtime. Set a Python function's runtime on its definition, not here.
	 */
	runtime?: FunctionRuntime;
	/**
	 * When present, replaces {@link FunctionDef.customDomains} for this branch.
	 * `[]` registers nothing on this branch. Omit the key: the default branch
	 * inherits the static list; other branches do not.
	 */
	customDomains?: string[];
}

/**
 * Per-branch tuning of functions under the deprecated `preview` key.
 * Only existing function slugs may be tuned — `Slug` is constrained to the
 * declared keys by {@link BranchTuningFn}.
 *
 * @deprecated Use top-level `branch: (branch) => ({ functions: { … } })`.
 */
export interface PreviewTuning<Slug extends string = string> {
	/**
	 * @deprecated Use top-level `functions` on the object returned by `branch`.
	 */
	functions?: Partial<Record<Slug, FunctionTuning>>;
}

/**
 * The per-branch tuning object returned by the `branch` closure. It can adjust branch
 * lifecycle (`parent`, `ttl`, `protected`), Postgres compute settings, and per-function
 * deploy tuning — but **cannot** add/remove services or functions. That guarantee is what
 * keeps the static secret set (and therefore `NeonEnv`) exact.
 */
export interface BranchTuning<Slug extends string = string> {
	/** Parent branch name used when creating a new branch. Not a Postgres setting. */
	parent?: string;
	/**
	 * Branch time-to-live: how long after creation the branch should auto-expire. Applied
	 * when creating a new branch and reconciled on existing branches (when `updateExisting`
	 * is set). Accepts a {@link DurationString} (autocompletes common values) or a number of
	 * seconds. Omit to keep the branch indefinitely.
	 *
	 * - {@link DurationString} — e.g. `"7d"`; autocompletes `"1h"`, `"6h"`, `"12h"`, `"1d"`,
	 *   `"3d"`, `"7d"`, `"14d"`, `"30d"`, and accepts any other `<integer><unit>` (units: `s`,
	 *   `m`, `h`, `d`, `w` — e.g. `"12h"`, `"2w"`). A **unit is required** — `"7"` is rejected;
	 *   for raw seconds pass a `number`.
	 * - `number` — custom TTL in **seconds** (e.g. `3600`)
	 * - `undefined` — no expiry; the branch persists until explicitly deleted
	 *
	 * The Neon API caps branch expiration at **30 days** from creation, so the resolved TTL must
	 * be `> 0` and `<= 30d`; the suggestions stay within that limit and anything longer is
	 * rejected at apply.
	 *
	 * @example "1d"   // ephemeral preview branch: expires a day after creation
	 * @example "7d"   // one-week TTL
	 * @example "30d"  // the maximum the API allows
	 * @example 3600   // 1 hour, expressed in seconds
	 */
	ttl?: DurationField<TtlSuggestion>;
	/** Whether the selected branch should be protected. Undefined means "leave as-is". */
	protected?: boolean;
	postgres?: PostgresConfig;
	/** Per-function deploy tuning, keyed by declared slug. */
	functions?: Partial<Record<Slug, FunctionTuning>>;
	/**
	 * @deprecated Use top-level `functions` on this object.
	 */
	preview?: PreviewTuning<Slug>;
}

/** Extract declared function slugs from top-level `functions` and/or `preview.functions`. */
type PreviewFunctionSlugs<Preview> = Preview extends { functions: infer F }
	? Extract<keyof F, string>
	: never;

// Config's Functions default is `Record<string, FunctionDef> | undefined`. A string
// index would otherwise union into FunctionSlugsOf as `string` and drop slug checking
// on positional `Config<Auth, DataApi, Preview>`.
type GaFunctionSlugs<Functions> = [Functions] extends [undefined]
	? never
	: string extends keyof NonNullable<Functions>
		? never
		: Extract<keyof NonNullable<Functions>, string>;

type FunctionSlugsOf<
	Preview extends PreviewInput | undefined,
	Functions extends Record<string, FunctionDef> | undefined = undefined,
> = [PreviewFunctionSlugs<Preview> | GaFunctionSlugs<Functions>] extends [never]
	? string
	: PreviewFunctionSlugs<Preview> | GaFunctionSlugs<Functions>;

/**
 * Signature of the `branch` closure. Generic over the static function homes so the
 * `functions` keys it may tune are constrained to the slugs actually declared.
 */
export type BranchTuningFn<
	Preview extends PreviewInput | undefined = PreviewInput | undefined,
	Functions extends Record<string, FunctionDef> | undefined = undefined,
> = (branch: BranchTarget) => BranchTuning<FunctionSlugsOf<Preview, Functions>>;

/** Signature of the function form of {@link Config.envFiles}. */
export type EnvFilesFn = (branch: BranchTarget) => readonly string[];

/**
 * A validated Neon branch policy — the value `defineConfig({ … })` returns and `neon.ts`
 * default-exports.
 *
 * Split into a **static** existential set (top-level service toggles and records) and a
 * **dynamic** per-branch `branch` closure for tuning. The static half is what makes the
 * secret set — and therefore `NeonEnv<typeof config>` and `parseEnv` — exact; the closure
 * can tune but never change what exists.
 *
 * Generic over the static fields so the type system can read the exact toggle/slug
 * literals; the defaults make the bare `Config` a usable "any policy" type for runtime
 * function signatures. The first three type parameters stay `Auth`, `DataApi`, `Preview`
 * so existing positional `Config<Auth, DataApi, Preview>` consumers keep compiling.
 */
export interface Config<
	Auth extends AuthInput | undefined = AuthInput | undefined,
	DataApi extends DataApiInput | undefined = DataApiInput | undefined,
	Preview extends PreviewInput | undefined = PreviewInput | undefined,
	Functions extends Record<string, FunctionDef> | undefined =
		| Record<string, FunctionDef>
		| undefined,
	Buckets extends Record<string, BucketDef> | undefined =
		| Record<string, BucketDef>
		| undefined,
	AiGateway extends ServiceToggleInput | undefined =
		| ServiceToggleInput
		| undefined,
> {
	/** Enable Neon Auth and manage only the settings declared here. */
	auth?: Auth;
	/**
	 * Neon Data API integration (GA). Static — drives `NeonEnv.dataApi`. A boolean/toggle, or
	 * a {@link DataApiConfig} object selecting the auth provider (`"neon"` / `"external"`) and
	 * runtime {@link DataApiSettings}. With `authProvider: "neon"` the policy must also enable
	 * top-level `auth`.
	 */
	dataApi?: DataApi;
	/**
	 * AI Gateway toggle (GA). Static — drives `NeonEnv.aiGateway`.
	 */
	aiGateway?: AiGateway;
	/**
	 * Lakebase Search toggle. Enabled installs the `lakebase_vector`
	 * (with `pgvector`) and `lakebase_text` extensions in the branch's database; `false`
	 * drops them, which Postgres refuses while a `lakebase_ann` or `lakebase_bm25` index
	 * depends on them. Omitted leaves the extensions alone. Requires Postgres 16 or later.
	 */
	search?: ServiceToggleInput;
	/**
	 * Functions to deploy, keyed by branch-unique slug (`^[a-z0-9]{1,20}$`).
	 */
	functions?: Functions;
	/**
	 * Object-storage buckets to create, keyed by bucket name.
	 */
	buckets?: Buckets;
	/**
	 * Function triggers, keyed by branch-unique name. Each value names the function
	 * (and, for `storage_object_created`, the bucket) it binds. Applied after functions
	 * are deployed. Triggers that exist remotely but are omitted here are left alone.
	 */
	triggers?: Record<string, FunctionTriggerDef>;
	/** Preview features and deprecated aliases for graduated services. */
	preview?: Preview;
	/** Per-branch tuning closure. Cannot change the static existential set. */
	branch?: BranchTuningFn<Preview, Functions>;
	/**
	 * Dotenv files that `neon env pull` without `--file`, `--service`, or `--env`, and the
	 * pull bundled into `link` / `checkout` / `deploy`, write the branch's Neon variables to,
	 * instead of the single default `.env` / `.env.local`. Paths are relative to the
	 * directory holding `neon.ts` and must stay inside it; each file's parent directory must
	 * exist. Local tooling only: nothing on the branch changes.
	 *
	 * A function receives the same {@link BranchTarget} as `branch` for the branch being
	 * pulled and returns the list for it. Resolve it with `resolveEnvFiles`.
	 */
	envFiles?: readonly string[] | EnvFilesFn;
	/**
	 * Experimental (unstable) features, isolated in their own namespace so they can change
	 * shape or disappear without touching the rest of the policy. See {@link ExperimentalInput}.
	 */
	experimental?: ExperimentalInput;
}

/**
 * Experimental (unstable) features. Currently just `hooks`. Kept out of the top-level
 * namespace — rather than a sibling of `auth` / `functions` / `branch` — as a signal that
 * this shape is still moving and isn't covered by the same stability guarantees as the rest
 * of the policy.
 */
export interface ExperimentalInput {
	/**
	 * Imperative lifecycle hooks (Preview) — run side effects (migrations, seeding, …) on the
	 * real `checkout` / `deploy` commands. The declarative companion to {@link Config.branch}:
	 * hooks never run during `plan` / `status` / `inspect`, so the diff engine stays sound.
	 * See {@link Hooks}.
	 */
	hooks?: Hooks;
}

// ─── Lifecycle hooks (Preview) ──────────────────────────────────────────────────
//
// Hooks are the **imperative** companion to the pure, declarative `branch` closure.
// `branch()` answers *"what should this branch look like?"* (and runs during `plan` /
// `status` / `apply`, so it must stay side-effect free). Hooks answer *"do this when a
// branch is created / checked out / deployed"* (migrations, seeding, notifications) and
// run **only** during the real `checkout` / `deploy` commands (and, for `create`,
// whenever those actually create a branch) — never during `plan` / `status` / `inspect`.

/**
 * Read-only git facts injected into every hook by the CLI. A hook can *read* the git state
 * (to name a branch, gate a migration, …) but the hooks never *drive* git — that keeps the
 * git → Neon relationship a loop-free, one-way edge (`git checkout` syncs Neon, never the
 * reverse). Populated from the surrounding repository; all fields except `available`,
 * `isDetached`, and `isDirty` are absent when {@link available} is `false` (not a git repo,
 * or `git` is not installed).
 *
 * What *triggered* this hook invocation — the installed git hook vs. an explicit CLI
 * command — is a separate concern; see {@link CheckoutEvent} / {@link DeployEvent} on each
 * hook context's `event` field, not this type.
 */
export interface GitContext {
	/** `false` when the command did not run inside a git work tree (or `git` is missing). */
	available: boolean;
	/** Current branch (`git symbolic-ref --short HEAD`). Undefined in detached-HEAD state. */
	branch?: string;
	/**
	 * `branch`, sanitized into a valid Neon branch name: lowercased, each `/`-separated
	 * segment reduced to `[a-z0-9-]`, empty results fall back to `"branch"`, clamped to 256
	 * characters. Undefined whenever `branch` is (detached HEAD, not a git repo, or `git` is
	 * unavailable). Prepend your own prefix with plain string concatenation, e.g.
	 * `` `preview/${git.neonSafeBranchName}` ``.
	 */
	neonSafeBranchName?: string;
	/** Full commit SHA of `HEAD`. */
	sha?: string;
	/** Abbreviated commit SHA of `HEAD`. */
	shortSha?: string;
	/** `true` when `HEAD` is detached (no current branch). */
	isDetached: boolean;
	/** `true` when the work tree has uncommitted changes (`git status --porcelain`). */
	isDirty: boolean;
	/** Default branch the remote points at (`origin/HEAD`), e.g. `"main"`, when resolvable. */
	defaultBranch?: string;
	/** `origin` remote URL, when configured. */
	remoteUrl?: string;
	/** Absolute path to the repository root (`git rev-parse --show-toplevel`). */
	repoRoot?: string;
}

/**
 * What triggered a `checkout` (and the `create` it may perform). `inputName` — what the user
 * typed at a Neon prompt, if anything — lives *inside* the event so narrowing on `event.type`
 * narrows `inputName` too (TypeScript only propagates discriminated-union narrowing within
 * the object actually holding the discriminant, not to sibling fields of an outer object):
 *
 * - `"git-checkout"` — the installed `post-checkout` git hook, via `neon git sync`. Carries
 *   the git branch that triggered it (`gitBranch`); `inputName` is always `undefined` here —
 *   nothing was typed at a Neon prompt. The sanitized Neon-safe form of that branch is on the
 *   sibling `git` context, at `git.neonSafeBranchName`.
 * - `"neon-checkout"` — an explicit `neon checkout` invocation. `inputName` is the name/id
 *   the user passed, or `undefined` when they omitted it (interactive picker).
 */
export type CheckoutEvent =
	| { type: "git-checkout"; gitBranch: string; inputName?: undefined }
	| { type: "neon-checkout"; inputName?: string };

/** What triggered a `deploy`. Currently always `"neon-deploy"` — an explicit `neon deploy` / `config apply` invocation; `deploy` is never triggered by the git hook. */
export type DeployEvent = { type: "neon-deploy" };

/**
 * The branch a hook is acting on — a resolved, live branch (unlike the pre-create
 * {@link BranchTarget} the `branch` closure may receive). Always carries a concrete `id`.
 */
export interface HookBranch {
	/** Neon project id the branch belongs to. */
	projectId: string;
	/** Neon branch id (`br-…`). */
	id: string;
	/** Branch name. */
	name: string;
	/** `true` when **this** operation created the branch (vs selecting an existing one). */
	created: boolean;
	/** Whether Neon marks the branch as the project default. */
	isDefault: boolean;
	/** Whether Neon marks the branch protected. */
	isProtected: boolean;
	/** Parent branch id, when known. */
	parentId?: string;
	/** Branch expiration timestamp, when set. */
	expiresAt?: string;
}

/**
 * A resolved branch's env vars, namespaced like `@neon/env`'s `NeonEnv<C>` — but **not**
 * generic over the policy. `@neon/config` cannot import the real, policy-exact `NeonEnv<C>`
 * (it lives in a package that itself depends on `@neon/config`, and importing it back would
 * be a dependency cycle), so every namespace here is optional regardless of what the policy
 * declares, rather than conditionally present/absent. `postgres` is the only field every
 * resolved branch actually has, so it stays the one non-optional namespace.
 */
export interface HookEnv {
	postgres: {
		databaseUrl: string;
		databaseUrlUnpooled: string;
	};
	/**
	 * `id` and `functionHostSuffix` locate the branch's functions:
	 * `functionBaseUrl("hello", { NEON_BRANCH_ID: env.branch?.id, NEON_FUNCTION_HOST_SUFFIX: env.branch?.functionHostSuffix })`
	 * from `@neon/env`. Shell hooks get them as `NEON_BRANCH_ID` / `NEON_FUNCTION_HOST_SUFFIX`.
	 */
	branch?: { name: string; id?: string; functionHostSuffix?: string };
	auth?: { baseUrl: string; jwksUrl: string };
	dataApi?: { url: string };
	storage?: {
		accessKeyId: string;
		secretAccessKey: string;
		endpoint: string;
		region: string;
	};
	aiGateway?: { apiKey: string; baseUrl: string };
}

/** Context passed to `hooks.checkout.before` (runs before the branch name is resolved). */
export interface CheckoutBeforeContext {
	event: CheckoutEvent;
	git: GitContext;
}

/**
 * Return value of a `hooks.checkout.before` **function** hook. Return `{ name }` to rewrite
 * the branch that will be checked out / created; return nothing to keep the resolved name.
 * Throw to abort the checkout. (Shell-command `before` hooks cannot rewrite the name — only
 * abort via a non-zero exit — since they have no return channel.)
 */
export interface CheckoutBeforeResult {
	/** Overrides the Neon branch name to check out / create. */
	name?: string;
}

/**
 * Context passed to `hooks.checkout.after` (branch resolved + env pulled). `env` is
 * {@link HookEnv} — every namespace optional; see that type for why it can't be the exact,
 * policy-typed `NeonEnv<C>`.
 */
export interface CheckoutAfterContext {
	branch: HookBranch;
	env: HookEnv;
	git: GitContext;
	event: CheckoutEvent;
}

/**
 * Context passed to `hooks.create.before` (runs before a new branch is created). Fires only
 * for a genuine creation — never for `checkout` selecting an existing branch. Unlike
 * `checkout.before`, this cannot rename the branch: by the time a `create` is reached, the
 * name is already resolved (rename via `checkout.before` if you need that).
 */
export interface CreateBeforeContext {
	/** Name of the branch about to be created. */
	branchName: string;
	git: GitContext;
	/** The event that triggered the enclosing `checkout` — `create` never runs standalone. */
	event: CheckoutEvent;
}

/** Context passed to `hooks.create.after` (branch created, policy applied, env pulled). `branch.created` is always `true` here. */
export interface CreateAfterContext {
	branch: HookBranch;
	env: HookEnv;
	git: GitContext;
	event: CheckoutEvent;
}

/** Context passed to `hooks.deploy.before` (branch resolved, policy not yet applied). */
export interface DeployBeforeContext {
	branch: HookBranch;
	git: GitContext;
	event: DeployEvent;
}

/** Context passed to `hooks.deploy.after` (policy applied, env pulled). */
export interface DeployAfterContext {
	branch: HookBranch;
	env: HookEnv;
	/** What the apply changed. */
	result: PushResult;
	git: GitContext;
	event: DeployEvent;
}

/**
 * A shell-command hook: a single command string, or a list of commands run sequentially
 * (each must exit 0 or the operation aborts). Commands run **non-interactively** (stdin is
 * not a TTY and `CI=1` is set) so an accidental interactive command fails fast instead of
 * hanging. Resolved Neon env vars are injected into the command's environment.
 */
export type ShellHook = string | string[];

/**
 * A lifecycle hook: either a (possibly async) function receiving a typed `Ctx`, or a
 * {@link ShellHook}. `before` hooks may influence/abort (functions can return `Result`,
 * any hook can throw to abort); `after` hooks observe (their return value is ignored).
 */
export type Hook<Ctx, Result = void> =
	| ((ctx: Ctx) => Result | Promise<Result>)
	| ShellHook;

/** Hooks for the `checkout` command (`neon checkout`). */
export interface CheckoutHooks {
	/** Runs before the branch is resolved; may rewrite the name (function form) or abort. */
	// biome-ignore lint/suspicious/noConfusingVoidType: a `before` hook may return an override or nothing — `void` (not `undefined`) is what lets a no-op `() => {}` validation hook type-check.
	before?: Hook<CheckoutBeforeContext, CheckoutBeforeResult | void>;
	/** Runs after checkout + env pull. Use `branch.created` to distinguish new vs existing. */
	after?: Hook<CheckoutAfterContext>;
}

/**
 * Hooks for branch **creation**. Fires only when `checkout` (or another consumer of the
 * runtime's create operation) actually creates a new branch — not when `checkout` selects
 * an existing one. Distinct from `checkout`, which brackets the whole `checkout` command
 * regardless of whether it created or selected a branch: use `create` when you specifically
 * care about the creation moment.
 */
export interface CreateHooks {
	/** Runs before the branch is created; throw/non-zero exit to abort. */
	before?: Hook<CreateBeforeContext, void>;
	/** Runs after the branch is created and the policy applied. */
	after?: Hook<CreateAfterContext>;
}

/** Hooks for the `deploy` command (`neon deploy` / `config apply`). */
export interface DeployHooks {
	/** Runs before the policy is applied; throw/non-zero exit to abort. */
	before?: Hook<DeployBeforeContext, void>;
	/** Runs after a successful apply + env pull. */
	after?: Hook<DeployAfterContext>;
}

/**
 * Imperative lifecycle hooks, keyed by the phase they bracket. Each phase exposes a
 * `before` (influence/abort) and `after` (observe) hook. Hooks never run during `plan` /
 * `status` / `inspect`.
 *
 * `env` in every `after` hook is the fixed {@link HookEnv}, not a policy-exact type — see
 * that type's doc comment for why.
 */
export interface Hooks {
	checkout?: CheckoutHooks;
	create?: CreateHooks;
	deploy?: DeployHooks;
}

/**
 * A function with all deploy defaults applied. `resolveConfig` fills in `runtime` so
 * downstream diff/apply never has to re-derive it.
 */
export interface ResolvedFunctionConfig {
	slug: string;
	name: string;
	source: string;
	/**
	 * Literal env values from `neon.ts`. Before a deploy, `pushConfig` adds the values
	 * resolved from {@link envVars}.
	 */
	env: Record<string, string>;
	/**
	 * The {@link FunctionEnvVar} declarations from {@link FunctionDef.env}, unresolved.
	 * Absent when the function declares none.
	 */
	envVars?: Record<string, FunctionEnvVar>;
	/**
	 * Packages the bundler leaves unresolved, normalized from
	 * {@link FunctionDef.externalPackages} with `includeFiles` defaulted.
	 *
	 * Absent rather than empty when undeclared, so a policy that never mentions it takes the
	 * pre-existing bundling path and produces the archive it always did.
	 */
	externalPackages?: ResolvedExternalPackage[];
	runtime: FunctionRuntime;
	/**
	 * {@link PythonFunctionDef.entrypoint}. Always set for a python314 function:
	 * `DEFAULT_PYTHON_ENTRYPOINT` (`"main:app"`) when neon.ts leaves it out. Absent for Node.
	 */
	entrypoint?: string;
	/** {@link PythonFunctionDef.build}, when set. */
	build?: string;
	bundler: FunctionBundlerInput;
	/**
	 * Local-development settings, passed through untouched from {@link FunctionDef.dev}
	 * (no defaults applied). Only consumed by `neon dev`; deploy ignores it.
	 */
	dev?: FunctionDevConfig;
	/**
	 * Normalized hostnames this function should own on the branch. Absent when this
	 * branch has no list to apply. Empty when tuning replaced the list with `[]`.
	 */
	customDomains?: string[];
}

export type ResolvedFunctionTrigger =
	| ResolvedFunctionScheduleTrigger
	| ResolvedFunctionStorageObjectCreatedTrigger;

export interface ResolvedFunctionScheduleTrigger {
	type: "schedule";
	name: string;
	functionSlug: string;
	cron: string;
	functionPath: string;
	/** Absent when the policy leaves the trigger's enabled state unmanaged. */
	enabled?: boolean;
}

export interface ResolvedFunctionStorageObjectCreatedTrigger {
	type: "storage_object_created";
	name: string;
	functionSlug: string;
	bucketName: string;
	prefix?: string;
	functionPath: string;
	/** Absent when the policy leaves the trigger's enabled state unmanaged. */
	enabled?: boolean;
}

/** A bucket with its access level defaulted to `private`. */
export interface ResolvedBucketConfig {
	name: string;
	access: BucketAccessLevel;
}

/**
 * Normalized {@link PreviewInput}. Only present on {@link ResolvedBranchConfig} when the
 * policy returned a `preview` block. `aiGatewayEnabled` follows the same
 * "present-and-not-`false`" semantics as `authEnabled` / `dataApiEnabled`.
 */
export interface ResolvedPreviewConfig {
	functions: ResolvedFunctionConfig[];
	buckets: ResolvedBucketConfig[];
	aiGatewayEnabled: boolean;
}

/**
 * Normalized Data API integration. Present on {@link ResolvedBranchConfig} only when the
 * policy enables `dataApi`. `authProvider` always resolves (defaults to `"neon"`); the
 * external-IdP wiring is present only for `"external"`; `settings` carries the camelCase
 * runtime settings (reconciled as an update when they drift).
 */
export interface ResolvedDataApiConfig {
	authProvider: DataApiAuthProvider;
	jwksUrl?: string;
	providerName?: string;
	jwtAudience?: string;
	settings?: DataApiSettings;
}

export interface ResolvedBranchConfig {
	parent?: string;
	ttlSeconds?: number;
	protected?: boolean;
	postgres?: PostgresConfig;
	/** Optional for compatibility with hand-built configs. */
	realtimePolicy?: "omitted" | "enabled" | "disabled";
	/** Realtime options to apply when {@link realtimePolicy} is `"enabled"`. */
	realtime?: RealtimeConfig;
	/** Optional for compatibility with hand-built configs. */
	searchPolicy?: "omitted" | "enabled" | "disabled";
	authEnabled: boolean;
	authSettings?: AuthConfig;
	dataApiEnabled: boolean;
	/** Optional for compatibility with hand-built configs. */
	dataApiPolicy?: "omitted" | "enabled" | "disabled";
	/**
	 * Resolved Data API integration. Present iff {@link dataApiEnabled} is `true`. Carries the
	 * create-time auth wiring and the updatable {@link DataApiSettings}.
	 */
	dataApi?: ResolvedDataApiConfig;
	preview?: ResolvedPreviewConfig;
	/**
	 * Resolved triggers from {@link Config.triggers}. Absent when none are declared
	 * (hand-built configs may omit it).
	 */
	triggers?: ResolvedFunctionTrigger[];
}

/**
 * One concrete change `pushConfig` made (or, in dry-run, would make) on the remote.
 */
export interface AppliedChange {
	/**
	 * `service` covers branch-scoped integrations driven by the branch policy (e.g.
	 * Neon Auth, Data API).
	 */
	kind: "branch" | "service";
	action: "create" | "update" | "delete" | "noop";
	identifier: string;
	details?: Record<string, unknown>;
}

/**
 * A diff entry that conflicts with the desired config. `pushConfig` throws
 * {@link PushConflictError} on the first call when conflicts exist; pass
 * `updateExisting: true` to apply mutable drift (settings, `protected`, TTL, project
 * rename). Immutable fields (region, Postgres major version) are always conflicts —
 * recreate the project to change them.
 */
export interface ConflictReport {
	kind: "branch";
	identifier: string;
	field: string;
	current: unknown;
	desired: unknown;
	reason: string;
}

/**
 * Result of a `pushConfig` invocation.
 */
export interface PushResult {
	projectId: string;
	orgId?: string;
	branchId: string;
	branchName: string;
	/**
	 * `true` when `pushConfig` was called with `{ dryRun: true }`. `applied` then records
	 * what **would** be applied on a real push; no API mutations were performed.
	 */
	dryRun: boolean;
	applied: AppliedChange[];
	conflicts: ConflictReport[];
	notices?: string[];
	/**
	 * Declared custom domains for this branch after the push (or what apply would
	 * leave in place). `cnameTarget` is omitted when the domain is not registered yet
	 * (dry-run of a new registration). An empty string means the region has no
	 * custom-domains front door.
	 */
	customDomains?: Array<{
		domain: string;
		slug: string;
		cnameTarget?: string;
	}>;
	/**
	 * Advisory findings from the push — a function that bundles a native dependency it never
	 * declared, or a staged package whose version could not be pinned.
	 *
	 * Returned rather than logged, because a library has no business choosing an output
	 * channel, and returned rather than left to an opt-in callback, because these are the
	 * only warning that a deployed function will fail at invoke and an unregistered callback
	 * is easy to never notice. Empty when there is nothing to report.
	 *
	 * Only populated by the built-in bundler: a caller that injects its own `bundleFunction`
	 * owns its own reporting.
	 */
	warnings: string[];
}
