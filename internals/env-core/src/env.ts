/**
 * The Neon env core — resolving a branch's env from the Neon API, and projecting it into
 * OS-level `{ KEY: value }` pairs.
 *
 * Private, and bundled into both consumers: `@neon/env` publishes it as `fetchEnv` /
 * `toEntries`, and the `neon` CLI needs the credential-reuse half in `reuse-secrets.ts`.
 * See `README.md` for why it is not published.
 *
 * The counterpart that reads `process.env` — `parseEnv` and its zod schemas — is not here. It
 * has no consumer outside `@neon/env`, so it stays in that package and imports this.
 */

import {
	type Config,
	type CredentialScope,
	createNeonApiFromOptions,
	credentialScopesSatisfied,
	deriveCredentialScopes,
	ErrorCode,
	isPlatformError,
	type NeonApi,
	type NeonBranchSnapshot,
	type NeonBranchStorageSnapshot,
	type NeonCredentialMeta,
	type NeonCredentialReveal,
	type NeonDatabaseSnapshot,
	type NeonEndpointSnapshot,
	type NeonRealtimeSecret,
	type NeonRealtimeSnapshot,
	type NeonRoleSnapshot,
	PlatformError,
	type ResolvedPreviewConfig,
	resolveConfig,
} from "@neon/config/v1";
import { withoutOriginsFunction } from "./realtime-origins.js";
import { defaultConnectionRole, NEON_DEFAULT_OWNER_ROLE } from "./roles.js";

/**
 * Mapping between the {@link NeonEnv} property paths and the OS-level env-var keys used
 * for cross-process transport (via `.env` files, `env run -- <cmd>`, or anything else
 * that talks to `process.env`).
 *
 * Each top-level key here is a {@link NeonEnv} namespace; the inner record maps the
 * camelCase property names exposed to TypeScript to the UPPER_SNAKE env-var names used
 * by the OS. Keep this in sync with {@link postgresEnvSchema} / {@link authEnvSchema} /
 * {@link dataApiEnvSchema} / {@link realtimeEnvSchema}.
 */

/**
 * Neon's default database, created with every project. When a branch has several databases
 * and none was requested, this is preferred for the `DATABASE_URL` so the common case (a
 * user added a second database next to `neondb`) auto-picks without asking.
 */
const NEON_DEFAULT_DATABASE = "neondb";

/**
 * Set only by `neon dev`: a JSON object mapping each function it serves to its localhost port,
 * which `functionBaseUrl` prefers over the deployed hostname.
 */
export const NEON_DEV_FUNCTION_PORTS = "NEON_DEV_FUNCTION_PORTS";

export const NEON_ENV_VAR_KEYS = {
	/**
	 * Branch identity. `NEON_BRANCH` carries the branch **name** and is injected into the
	 * Neon Functions runtime on every branch (including the default) by default. `env pull` /
	 * `neon dev` / `neon-env run` emit it too so local dev mirrors the deployed runtime.
	 */
	branch: {
		name: "NEON_BRANCH",
		id: "NEON_BRANCH_ID",
		/**
		 * Shared by every function on the branch, with a leading dot
		 * (`.compute.c-2.us-east-2.aws.neon.tech`). A function's host is
		 * `<NEON_BRANCH_ID>-<slug><NEON_FUNCTION_HOST_SUFFIX>`.
		 */
		functionHostSuffix: "NEON_FUNCTION_HOST_SUFFIX",
	},
	postgres: {
		databaseUrl: "DATABASE_URL",
		databaseUrlUnpooled: "DATABASE_URL_UNPOOLED",
	},
	auth: {
		baseUrl: "NEON_AUTH_BASE_URL",
		jwksUrl: "NEON_AUTH_JWKS_URL",
	},
	dataApi: {
		url: "NEON_DATA_API_URL",
	},
	realtime: {
		url: "NEON_REALTIME_URL",
		secret: "NEON_REALTIME_SECRET",
	},
	/**
	 * Object storage (Preview). The S3 SDKs read `AWS_*` from their standard config chain, so
	 * a branch credential + `neon dev` / `env pull` makes object storage work from env alone.
	 * `region` is injected under the SDK-standard `AWS_REGION`.
	 */
	storage: {
		accessKeyId: "AWS_ACCESS_KEY_ID",
		secretAccessKey: "AWS_SECRET_ACCESS_KEY",
		endpoint: "AWS_ENDPOINT_URL_S3",
		region: "AWS_REGION",
	},
	/**
	 * AI Gateway (Preview). Exposed under the Neon-branded env vars the deployed Functions
	 * runtime injects: `apiKey` is the minted credential's bearer (`NEON_AI_GATEWAY_TOKEN`)
	 * and `baseUrl` is the bare branch gateway host (`NEON_AI_GATEWAY_BASE_URL`,
	 * `scheme://host`, no path). Clients like `@neon/ai-sdk-provider` read these and append the
	 * dialect route (`/v1`, `/openai/v1`, `/anthropic/v1`) themselves (https://github.com/vercel/ai/pull/15997).
	 */
	aiGateway: {
		apiKey: "NEON_AI_GATEWAY_TOKEN",
		baseUrl: "NEON_AI_GATEWAY_BASE_URL",
	},
} as const;

/**
 * When an unscoped resolve includes `NEON_FUNCTION_HOST_SUFFIX`: `declared` when the policy
 * declares a function, `always` for a branch read without a policy.
 */
export type FunctionHostSuffixMode = "declared" | "always";

/**
 * Branch identity for the resolved branch. Always present on a `fetchEnv` result (the branch
 * name is always known); on a `parseEnv` result it's present only when `NEON_BRANCH` was
 * injected into `process.env` (the Functions runtime injects it by default, as do `neon dev` /
 * `neon-env run` / `env pull`). `name` is the branch **name** (e.g. `main`, `preview/foo`).
 * `id` and `functionHostSuffix` are what `functionBaseUrl` builds a function's URL from; they
 * are absent from env written before they existed.
 */
export interface NeonBranchEnv {
	name: string;
	id?: string;
	functionHostSuffix?: string;
}

/** Per-namespace inner shapes. Exposed so consumers can name the parts independently. */
export interface NeonPostgresEnv {
	/**
	 * Pooled connection string (via Neon's PgBouncer pooler). The right default for
	 * serverless drivers (`@neondatabase/serverless`, edge runtimes, Postgres.js, …).
	 */
	databaseUrl: string;
	/**
	 * Direct (unpooled) connection string. Use this when you need session-level
	 * features (`LISTEN`/`NOTIFY`, prepared statements across calls, transactions
	 * spanning round-trips) that PgBouncer's transaction-mode pooling drops.
	 */
	databaseUrlUnpooled: string;
}

/**
 * Bits of a Neon Auth integration for the resolved branch. Only present on `NeonEnv`
 * when the branch policy enables `auth`.
 *
 * Neon Auth exposes the `baseUrl` (which doubles as the publishable client identifier) and
 * the `jwksUrl` used to verify tokens it issues. `fetchEnv` reads both from the live
 * integration; `parseEnv` reads them from `process.env` (`NEON_AUTH_BASE_URL` /
 * `NEON_AUTH_JWKS_URL`).
 */
export interface NeonAuthEnv {
	baseUrl: string;
	/** JWKS URL for verifying tokens issued by Neon Auth (`NEON_AUTH_JWKS_URL`). */
	jwksUrl: string;
}

/** Bits of a Neon Data API integration. Only present when the branch policy enables it. */
export interface NeonDataApiEnv {
	url: string;
}

/** Connection values for a branch with Realtime enabled. */
export interface NeonRealtimeEnv {
	/**
	 * Realtime endpoint passed to `createRealtimeClient`: the `https://` URL the Neon API
	 * returns, the same value Neon Functions get as `NEON_REALTIME_URL`.
	 */
	url: string;
	/** Server-only key passed to `createRealtime`. Never expose it to browser code. */
	secret: string;
}

/**
 * S3-compatible object-storage access for the branch. Present on `NeonEnv` only
 * when the policy declares `buckets` (or deprecated `preview.buckets`). Combines a minted branch credential's access
 * keys (`accessKeyId` = the credential's full token id, e.g. `nak_live_…`, which is what the
 * storage gateway authenticates against; `secretAccessKey` = its
 * `s3_secret_access_key`) with the branch's non-secret connection details
 * (`endpoint`/`region`, from `GET .../storage`). Projects to the AWS SDK's
 * standard config env (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`,
 * `AWS_REGION`) so the S3 client works from env alone. Neon's storage gateway always
 * requires path-style addressing, so set `forcePathStyle: true` on your S3 client.
 */
export interface NeonStorageEnv {
	accessKeyId: string;
	secretAccessKey: string;
	/** S3-compatible endpoint URL for the branch. */
	endpoint: string;
	/** AWS region string (e.g. `us-east-2`). Injected as `AWS_REGION`. */
	region: string;
}

/**
 * AI Gateway access for the branch. Present on `NeonEnv` only when the policy
 * enables `aiGateway` (or deprecated `preview.aiGateway`). `apiKey` is the minted credential's bearer (`api_token`);
 * `baseUrl` is the bare branch-scoped gateway host
 * (`https://<branchId>-api.ai.<region>.…`, no path). Projects to the Neon-branded env
 * (`NEON_AI_GATEWAY_TOKEN`, `NEON_AI_GATEWAY_BASE_URL`); clients like `@neon/ai-sdk-provider`
 * append the dialect route (`/v1`, `/openai/v1`, `/anthropic/v1`) themselves.
 */
export interface NeonAiGatewayEnv {
	apiKey: string;
	baseUrl: string;
}

/**
 * Empty record alias used as the "false" branch of the conditional namespace adds below.
 * `Record<never, never>` is the no-op for intersection — the cleaner alternative to `{}`,
 * which biome rejects (it means "any non-null", not "empty object").
 */
type NoNamespace = Record<never, never>;

/**
 * Resolve a **static** service toggle (the value of `config.auth` / `config.dataApi`) to a
 * type-level boolean. The whole-thing wrapping (`[T] extends […]`) turns off distribution
 * so a union/`undefined` is checked as one unit:
 *
 * - `false` / `{ enabled: false }` / `undefined` → `false`
 * - `true` / `{ enabled: true }` / any other object (`{}`, `{ enabled?: boolean }`) → `true`
 *   (a present toggle defaults to enabled)
 * - the bare `boolean | ServiceToggle | undefined` (the default `Config` param, no literal
 *   info) → `false`, so an untyped policy yields just `{ postgres }`.
 */
type ServiceOn<T> = [T] extends [false]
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

/** True when `T` has at least one known key; `false` for `{}` / `never`. */
type HasKeys<T> = [keyof T] extends [never] ? false : true;

type OrBool<A extends boolean, B extends boolean> = A extends true ? true : B;

/**
 * Whether a top-level optional record (GA `functions` / `buckets`) has known keys.
 * A string index signature (`Record<string, …>`, the default `Config` param) is treated
 * as empty so an untyped policy yields just `{ postgres }`, matching {@link HasPreviewBuckets}.
 */
type HasGaRecord<T> = [NonNullable<T>] extends [never]
	? false
	: string extends keyof NonNullable<T>
		? false
		: HasKeys<NonNullable<T>>;

type HasGaToggle<T> = [NonNullable<T>] extends [never]
	? false
	: ServiceOn<NonNullable<T>>;

/**
 * Whether the policy declares at least one object-storage bucket (`buckets` or
 * deprecated `preview.buckets`). Drives whether {@link NeonEnv} carries the `storage`
 * namespace.
 *
 * The leading `[never]` guard is load-bearing: when a policy has no `preview` at all,
 * `NonNullable<C["preview"]>` is `never`, and without the guard the `extends { … }` probe
 * below would vacuously match (everything extends `never`-derived shapes) and `HasKeys<never>`
 * would resolve `true`, wrongly adding the namespace. The guard short-circuits to `false`.
 */
type HasPreviewBuckets<C extends Config> = [NonNullable<C["preview"]>] extends [
	never,
]
	? false
	: NonNullable<C["preview"]> extends { buckets: infer B }
		? HasKeys<NonNullable<B>>
		: false;

type HasBuckets<C extends Config> = OrBool<
	HasGaRecord<C["buckets"]>,
	HasPreviewBuckets<C>
>;

/**
 * Whether the policy enables the AI Gateway (`aiGateway` or deprecated `preview.aiGateway`).
 * Drives whether {@link NeonEnv} carries the `aiGateway` namespace.
 */
type HasPreviewAiGateway<C extends Config> = [
	NonNullable<C["preview"]>,
] extends [never]
	? false
	: NonNullable<C["preview"]> extends { aiGateway: infer A }
		? ServiceOn<NonNullable<A>>
		: false;

/** Whether the policy statically enables Realtime under `preview.realtime`. */
type RealtimeOn<C extends Config> = [NonNullable<C["preview"]>] extends [never]
	? false
	: NonNullable<C["preview"]> extends { realtime: infer R }
		? ServiceOn<NonNullable<R>>
		: false;

type AiGatewayOn<C extends Config> = OrBool<
	HasGaToggle<C["aiGateway"]>,
	HasPreviewAiGateway<C>
>;

/**
 * Static, namespaced shape of `fetchEnv` / `parseEnv`'s return value. Generic over the
 * {@link Config} so the type system knows which optional namespaces are present.
 *
 * Because the secret-bearing toggles live in the **static** config (not inside a per-branch
 * closure), namespace presence is a direct read of those fields — no union-across-branches,
 * no default-config escape hatch:
 *
 * - `postgres` is always present.
 * - `auth` is added iff `config.auth` is statically enabled.
 * - `dataApi` is added iff `config.dataApi` is statically enabled.
 * - `realtime` is added iff `config.preview.realtime` is statically enabled.
 * - `storage` is added iff `config.buckets` (or deprecated `preview.buckets`) declares at least one bucket.
 * - `aiGateway` is added iff `config.aiGateway` (or deprecated `preview.aiGateway`) is statically enabled.
 */
export type NeonEnv<C extends Config = Config> = {
	postgres: NeonPostgresEnv;
	/**
	 * Branch identity (`NEON_BRANCH`). Optional because `parseEnv` only surfaces it when the
	 * var was injected; `fetchEnv` always populates it.
	 */
	branch?: NeonBranchEnv;
} & (ServiceOn<NonNullable<C["auth"]>> extends true
	? { auth: NeonAuthEnv }
	: NoNamespace) &
	(ServiceOn<NonNullable<C["dataApi"]>> extends true
		? { dataApi: NeonDataApiEnv }
		: NoNamespace) &
	(RealtimeOn<C> extends true ? { realtime: NeonRealtimeEnv } : NoNamespace) &
	(HasBuckets<C> extends true ? { storage: NeonStorageEnv } : NoNamespace) &
	(AiGatewayOn<C> extends true
		? { aiGateway: NeonAiGatewayEnv }
		: NoNamespace);

// ───────────────────────── env-var key filtering ─────────────────────────

/**
 * OS-level env-var keys grouped by the {@link NeonEnv} namespace they populate. Only the
 * **input** vars `parseEnv` validates are listed — the output-only aliases in
 * {@link NEON_ENV_VAR_KEYS} (`NEON_AI_GATEWAY_TOKEN`, …) are intentionally absent, so they
 * are not selectable in a `parseEnv(config, keys)` filter. Keep in sync with
 * {@link EnvKeyToProp}.
 */
interface EnvKeysByNamespace {
	postgres: "DATABASE_URL" | "DATABASE_URL_UNPOOLED";
	branch: "NEON_BRANCH" | "NEON_BRANCH_ID" | "NEON_FUNCTION_HOST_SUFFIX";
	auth: "NEON_AUTH_BASE_URL" | "NEON_AUTH_JWKS_URL";
	dataApi: "NEON_DATA_API_URL";
	realtime: "NEON_REALTIME_URL" | "NEON_REALTIME_SECRET";
	storage:
		| "AWS_ACCESS_KEY_ID"
		| "AWS_SECRET_ACCESS_KEY"
		| "AWS_ENDPOINT_URL_S3"
		| "AWS_REGION";
	aiGateway: "NEON_AI_GATEWAY_TOKEN" | "NEON_AI_GATEWAY_BASE_URL";
}

/** The {@link NeonEnv} namespace interface backing each namespace key. */
interface NamespaceEnv {
	postgres: NeonPostgresEnv;
	branch: NeonBranchEnv;
	auth: NeonAuthEnv;
	dataApi: NeonDataApiEnv;
	realtime: NeonRealtimeEnv;
	storage: NeonStorageEnv;
	aiGateway: NeonAiGatewayEnv;
}

/** OS-level env-var key → the camelCase property it sets on its namespace object. */
interface EnvKeyToProp {
	DATABASE_URL: "databaseUrl";
	DATABASE_URL_UNPOOLED: "databaseUrlUnpooled";
	NEON_BRANCH: "name";
	NEON_BRANCH_ID: "id";
	NEON_FUNCTION_HOST_SUFFIX: "functionHostSuffix";
	NEON_AUTH_BASE_URL: "baseUrl";
	NEON_AUTH_JWKS_URL: "jwksUrl";
	NEON_DATA_API_URL: "url";
	NEON_REALTIME_URL: "url";
	NEON_REALTIME_SECRET: "secret";
	AWS_ACCESS_KEY_ID: "accessKeyId";
	AWS_SECRET_ACCESS_KEY: "secretAccessKey";
	AWS_ENDPOINT_URL_S3: "endpoint";
	AWS_REGION: "region";
	NEON_AI_GATEWAY_TOKEN: "apiKey";
	NEON_AI_GATEWAY_BASE_URL: "baseUrl";
}

/**
 * The OS-level env-var keys selectable for a given policy: the union of input vars across
 * exactly the namespaces {@link NeonEnv}<C> carries. Drives the typesafe autocomplete of the
 * `keys` filter — selecting a var from a namespace the policy does not enable is a type error
 * (e.g. `NEON_AUTH_BASE_URL` is only offered once the policy turns on `auth`).
 */
export type SelectableEnvKey<C extends Config> =
	EnvKeysByNamespace[keyof NeonEnv<C> & keyof EnvKeysByNamespace];

/**
 * The result shape of a **filtered** `parseEnv(config, keys)` call: the namespaced
 * {@link NeonEnv} restricted to exactly the selected OS-level keys `K`. Namespaces with no
 * selected key are dropped, and within a kept namespace only the selected properties survive
 * — selecting just `["DATABASE_URL"]` yields `{ postgres: { databaseUrl: string } }`, with no
 * `databaseUrlUnpooled`.
 *
 * The policy gating lives on the `parseEnv` overload (which binds `K` to
 * {@link SelectableEnvKey}); this type only needs the selection, so it takes a bare
 * `K extends string` and filters with `Extract`. The outer mapped type's `as` clause drops
 * any namespace whose intersection with the selection is empty (`[…] extends [never]`,
 * tuple-wrapped to switch off distribution); the inner one re-keys each selected OS var to its
 * camelCase property and looks the value type up on the canonical namespace interface, so it
 * stays correct if a field ever stops being a plain `string`.
 */
export type FilteredNeonEnv<K extends string> = {
	[N in keyof EnvKeysByNamespace as [
		Extract<K, EnvKeysByNamespace[N]>,
	] extends [never]
		? never
		: N]: {
		// NonNullable: a selected key is required even where the full namespace leaves it optional.
		[P in Extract<K, EnvKeysByNamespace[N]> as EnvKeyToProp[P &
			keyof EnvKeyToProp]]: NonNullable<
			NamespaceEnv[N][EnvKeyToProp[P & keyof EnvKeyToProp] &
				keyof NamespaceEnv[N]]
		>;
	};
};

/**
 * A filtered result when the exact runtime contents of a key array are unknown. Both the
 * namespace and its selected properties are optional because the array may omit any member of
 * its element union, or be empty.
 */
type OptionalFilteredNeonEnv<K extends string> = {
	[N in keyof EnvKeysByNamespace as [
		Extract<K, EnvKeysByNamespace[N]>,
	] extends [never]
		? never
		: N]?: {
		[P in Extract<K, EnvKeysByNamespace[N]> as EnvKeyToProp[P &
			keyof EnvKeyToProp]]?: NamespaceEnv[N][EnvKeyToProp[P &
			keyof EnvKeyToProp] &
			keyof NamespaceEnv[N]];
	};
};

/** Whether `T` is a union rather than one concrete type. */
type IsUnion<T, Whole = T> = T extends Whole
	? [Whole] extends [T]
		? false
		: true
	: never;

/** Whether any fixed tuple position can hold more than one key at runtime. */
type TupleHasUnion<T extends readonly unknown[]> = T extends readonly []
	? false
	: T extends readonly [infer Head, ...infer Tail extends readonly unknown[]]
		? true extends IsUnion<Head>
			? true
			: TupleHasUnion<Tail>
		: true;

/**
 * The sound result of selecting an array of OS-level env-var keys.
 *
 * Inline literal tuples remain exact. Widened arrays, rest tuples, and tuple positions whose
 * value is a union are conservative because their runtime contents may be any subset of the
 * element type. The leading conditional distributes unions of whole literal tuples, preserving
 * each exact alternative.
 */
export type SelectedNeonEnv<Keys extends readonly string[]> =
	Keys extends readonly string[]
		? number extends Keys["length"]
			? OptionalFilteredNeonEnv<Keys[number]>
			: TupleHasUnion<Keys> extends true
				? OptionalFilteredNeonEnv<Keys[number]>
				: FilteredNeonEnv<Keys[number]>
		: never;

type StorageCredentialEnvKey = "AWS_ACCESS_KEY_ID" | "AWS_SECRET_ACCESS_KEY";

type StorageKeyPairError = {
	readonly "fetchEnv keys must include AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY together": never;
};

type TupleDefinitelyContains<
	Keys extends readonly string[],
	Key extends string,
> = Keys extends readonly [
	infer Head extends string,
	...infer Tail extends readonly string[],
]
	? [Head] extends [Key]
		? true
		: TupleDefinitelyContains<Tail, Key>
	: false;

type TupleDefinitelyContainsStoragePair<Keys extends readonly string[]> =
	TupleDefinitelyContains<Keys, "AWS_ACCESS_KEY_ID"> extends true
		? TupleDefinitelyContains<Keys, "AWS_SECRET_ACCESS_KEY"> extends true
			? true
			: false
		: false;

/**
 * Reject a fixed key tuple that contains only one half of the storage credential. Dynamic
 * arrays are checked at runtime because their contents are not known to TypeScript.
 */
type InvalidStorageKeyTuple<Keys extends readonly string[]> =
	Keys extends unknown
		? number extends Keys["length"]
			? never
			: [Extract<Keys[number], StorageCredentialEnvKey>] extends [never]
				? never
				: TupleDefinitelyContainsStoragePair<Keys> extends true
					? never
					: Keys
		: never;

type StorageKeyPairConstraint<Keys extends readonly string[]> = [
	InvalidStorageKeyTuple<Keys>,
] extends [never]
	? unknown
	: StorageKeyPairError;

type FetchEnvKeysFromArgs<Args extends readonly unknown[]> = Args[0] extends {
	keys: infer Keys extends readonly string[];
}
	? Keys
	: never;

type StorageKeyPairArgsConstraint<Args extends readonly unknown[]> =
	StorageKeyPairConstraint<FetchEnvKeysFromArgs<Args>>;

/** Preserve the same pair rule for callers that explicitly provide the legacy `K` generic. */
type StorageKeyUnionConstraint<K extends string> = [
	Extract<K, StorageCredentialEnvKey>,
] extends [never]
	? unknown
	: StorageCredentialEnvKey extends K
		? unknown
		: StorageKeyPairError;

export interface FetchEnvOptions {
	/**
	 * Neon project id. **Required** — the management API addresses branches through their
	 * project. Resolve it in your CLI (e.g. neonctl) and pass it in.
	 */
	projectId: string;
	/**
	 * Neon branch — its **name** (e.g. `main`) or its id (`br-…`). **Required** (or pass the
	 * legacy {@link FetchEnvOptions.branchId}). Resolved against the project's branches by
	 * id first, then by name, so either form works.
	 */
	branch?: string;
	/**
	 * @deprecated Legacy id-only field. Prefer {@link FetchEnvOptions.branch}, which accepts
	 * a branch name or id. Still honored for backward compatibility; ignored when `branch`
	 * is set.
	 */
	branchId?: string;
	/**
	 * Neon API key. Resolved via the standard chain (option → `NEON_API_KEY` →
	 * `~/.config/neonctl/credentials.json`) when omitted. Ignored when a custom `api`
	 * is supplied.
	 */
	apiKey?: string;
	/**
	 * Neon **management** API base URL (not the Auth base URL). Falls back to
	 * `NEON_API_HOST`, then production. Ignored when a custom `api` is supplied.
	 */
	apiHost?: string;
	/**
	 * Inject a custom NeonApi adapter. Primarily used by tests; production callers can rely
	 * on the default real adapter built from `apiKey`.
	 */
	api?: NeonApi;
	/**
	 * Role name to fetch credentials for. When omitted, the connection role is auto-picked:
	 * the only role on the branch, else Neon's default owner (`neondb_owner`), else the
	 * single role left after dropping the managed Auth/Data API roles
	 * (`authenticator`/`anonymous`/`authenticated`). Throws {@link PlatformError} with
	 * `PLATFORM_AMBIGUOUS_BRANCH_AUTH` only when more than one app role remains.
	 */
	roleName?: string;
	/**
	 * Database name. When omitted, it is auto-picked: Neon's default `neondb` if present,
	 * else the only database on the branch. Throws {@link PlatformError} with
	 * `PLATFORM_AMBIGUOUS_BRANCH_AUTH` when the branch has several databases and none is
	 * `neondb` (pass `databaseName` to disambiguate), and `PLATFORM_BRANCH_NOT_FOUND` when
	 * the branch has no databases or the requested `databaseName` does not exist.
	 */
	databaseName?: string;
}

/**
 * Resolve the project + branch this process should target, then fetch live Neon
 * connection strings for that branch over the network. Async — calls the Neon API.
 *
 * Use this from build scripts and the `neon-env run` command, where top-level await is
 * fine. For application code that needs a synchronous bootstrap (most frameworks: Drizzle
 * config, Next.js, Vite, etc.), inject env vars via `neon-env run -- <cmd>` and use
 * {@link parseEnv} instead — same {@link NeonEnv} shape, but a sync call against
 * `process.env`.
 *
 * Filesystem- and env-agnostic: pass `projectId` and the target `branch` (name or id)
 * explicitly (resolve them in your CLI, e.g. neonctl).
 *
 * ```ts
 * import config from "../neon";
 * import { fetchEnv } from "@neon/env";
 *
 * const env = await fetchEnv(config, { projectId: "patient-art-12345", branch: "main" });
 * const db = drizzle(neon(env.postgres.databaseUrl), { schema });
 * ```
 *
 * Pass `keys` to fetch only some of them — see the overload below.
 *
 * The package does **not** read `process.env`, mutate it, or touch the filesystem. Everything
 * it returns comes from the Neon API, so a value the API cannot produce (a one-time secret
 * issued to a previous call) is minted afresh rather than recovered. Callers that hold
 * persisted secrets and want to keep them use {@link fetchEnvReusingSecrets}, which decides
 * what is still valid and narrows this call's `keys` accordingly.
 */
export async function fetchEnv<
	const C extends Config,
	const Args extends readonly [
		options: FetchEnvOptions & {
			/**
			 * Fetch only these OS-level env vars, instead of everything the policy enables. The
			 * keys autocomplete from the policy ({@link SelectableEnvKey}), and the result is
			 * narrowed to match ({@link SelectedNeonEnv}). Inline literal arrays produce an exact
			 * result; runtime-built arrays make their possible namespaces and properties optional.
			 * `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` must be selected together.
			 *
			 * The point is not just a smaller result: **work is skipped too.** Leave out
			 * `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `NEON_AI_GATEWAY_TOKEN` and no branch
			 * credential is minted at all, so a caller that already holds valid secrets can refresh
			 * everything else without issuing a new one. The non-secret vars of the same features
			 * (`AWS_ENDPOINT_URL_S3`, `AWS_REGION`, `NEON_AI_GATEWAY_BASE_URL`) are not
			 * credential-backed and stay available on their own.
			 *
			 * The selection **intersects** with the policy rather than overriding it: naming a var
			 * the branch policy does not enable is not an error, it simply yields nothing.
			 */
			keys: readonly SelectableEnvKey<C>[];
		},
	],
>(
	config: C,
	...args: Args & StorageKeyPairArgsConstraint<NoInfer<Args>>
): Promise<SelectedNeonEnv<FetchEnvKeysFromArgs<NoInfer<Args>>>>;
export async function fetchEnv<
	const C extends Config,
	const K extends SelectableEnvKey<C> = never,
>(
	config: C,
	options: [NoInfer<K>] extends [never]
		? never
		: FetchEnvOptions & {
				keys: readonly NoInfer<K>[];
			} & StorageKeyUnionConstraint<NoInfer<K>>,
): Promise<FilteredNeonEnv<NoInfer<K>>>;
export async function fetchEnv<const C extends Config>(
	config: C,
	options: FetchEnvOptions & { keys?: never },
): Promise<NeonEnv<C>>;
/** Diagnostic-only fallback: valid keyed calls resolve through the exact overload above. */
export async function fetchEnv<
	const C extends Config,
	const Keys extends readonly SelectableEnvKey<C>[],
>(
	config: C,
	options: FetchEnvOptions & { keys: Keys } & StorageKeyPairError,
): Promise<never>;
export async function fetchEnv(
	config: Config,
	options: FetchEnvOptions & { keys?: readonly string[] },
): Promise<unknown> {
	if (options.keys) assertStorageCredentialKeyPair(options.keys);
	return fetchEnvKeys(config, options, options.keys ?? null);
}

function assertStorageCredentialKeyPair(keys: readonly string[]): void {
	const hasAccessKey = keys.includes(NEON_ENV_VAR_KEYS.storage.accessKeyId);
	const hasSecretKey = keys.includes(
		NEON_ENV_VAR_KEYS.storage.secretAccessKey,
	);
	if (hasAccessKey === hasSecretKey) return;
	throw new TypeError(
		"fetchEnv: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be selected together. Pass both in `keys`, or omit both.",
	);
}

/**
 * Starts a read now and keeps an unread rejection from crashing the process; the caller
 * awaits it (and sees the error) when its turn comes. The read is called synchronously and
 * its own promise returned, so errors surface in the same order as a direct call; a
 * synchronous throw becomes the returned rejection.
 */
function started<T>(read: () => Promise<T>): Promise<T> {
	let promise: Promise<T>;
	try {
		promise = read();
	} catch (error) {
		promise = Promise.reject(error);
	}
	promise.catch(() => undefined);
	return promise;
}

/** Fail loudly when selected-key dependency planning and execution disagree. */
function requiredValue<T>(value: T | null, description: string): T {
	if (value === null) {
		throw new Error(`fetchEnv: missing ${description}.`);
	}
	return value;
}

const REALTIME_POLL_INTERVAL_MS = 1_000;

/**
 * Wait for asynchronous Realtime provisioning/rotation before reading its secret. The
 * secret endpoint deliberately returns 404 until provisioning finishes, and during a
 * rotation it can still expose the previous key while `pending` is true.
 */
async function resolveRealtimeEnv(args: {
	api: NeonApi;
	projectId: string;
	branch: NeonBranchSnapshot;
	wantsUrl: boolean;
	wantsSecret: boolean;
	timeoutMs: number;
	optional: boolean;
}): Promise<Partial<NeonRealtimeEnv>> {
	const getRealtime = args.api.getProjectBranchRealtime;
	if (!getRealtime) {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"fetchEnv cannot resolve Realtime: this NeonApi adapter does not implement getProjectBranchRealtime.",
		);
	}
	const getSecret = args.api.getProjectBranchRealtimeSecret;

	const deadline = Date.now() + args.timeoutMs;
	let resolvedEnv: Partial<NeonRealtimeEnv> | undefined;
	while (resolvedEnv === undefined) {
		const snapshot: NeonRealtimeSnapshot = await getRealtime.call(
			args.api,
			args.projectId,
			args.branch.id,
		);
		if (!snapshot.pending) {
			if (!snapshot.enabled && args.optional) return {};
			if (!snapshot.enabled) {
				throw new PlatformError(
					ErrorCode.NotFound,
					[
						`fetchEnv: branch policy enables realtime but Realtime is disabled on branch ${args.branch.name} (${args.branch.id}).`,
						"Enable it via `apply(config, { projectId, branchId })` (or `npx neon deploy`) and re-run fetchEnv. Or set realtime to false or omit it.",
					].join(" "),
					{
						details: {
							projectId: args.projectId,
							branchId: args.branch.id,
						},
					},
				);
			}

			let secret: NeonRealtimeSecret | undefined;
			if (args.wantsSecret) {
				if (!getSecret) {
					throw new PlatformError(
						ErrorCode.FeatureUnavailable,
						"fetchEnv cannot resolve NEON_REALTIME_SECRET: this NeonApi adapter does not implement getProjectBranchRealtimeSecret.",
					);
				}
				secret = await getSecret.call(
					args.api,
					args.projectId,
					args.branch.id,
				);
			}
			if (!secret?.pending) {
				resolvedEnv = {
					...(args.wantsUrl
						? {
								url: requiredRealtimeInvocationUrl(
									snapshot,
									args.branch,
								),
							}
						: {}),
					...(secret ? { secret: secret.secret } : {}),
				};
			}
		}

		if (resolvedEnv === undefined) {
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				throw new PlatformError(
					ErrorCode.ServerError,
					`Timed out waiting for a Realtime change on branch ${args.branch.name} (${args.branch.id}). It may still be in progress.`,
					{ details: { branchId: args.branch.id } },
				);
			}
			await new Promise((resolve) =>
				setTimeout(
					resolve,
					Math.min(REALTIME_POLL_INTERVAL_MS, remainingMs),
				),
			);
		}
	}
	return resolvedEnv;
}

function requiredRealtimeInvocationUrl(
	snapshot: NeonRealtimeSnapshot,
	branch: NeonBranchSnapshot,
): string {
	if (snapshot.invocationUrl !== undefined && snapshot.invocationUrl !== "") {
		return snapshot.invocationUrl;
	}
	throw new PlatformError(
		ErrorCode.ServerError,
		`Realtime is enabled on branch ${branch.name} (${branch.id}), but the Neon API returned no invocation URL.`,
		{ details: { branchId: branch.id } },
	);
}

/**
 * The {@link fetchEnv} body, with the key selection as a plain argument and no generic
 * narrowing. Exists for callers that compute the selection at runtime — notably
 * {@link fetchEnvReusingSecrets}, which decides which keys it still needs by checking the
 * branch — since the public overload's `keys` is bound to a literal union those callers cannot
 * produce without asserting.
 *
 * `keys === null` selects everything the policy enables.
 */
export async function fetchEnvKeys(
	config: Config,
	options: FetchEnvKeysOptions,
	keys: readonly string[] | null,
): Promise<ResolvedNeonEnv> {
	return (await fetchEnvKeysState(config, options, keys)).env;
}

export type FetchEnvKeysState = {
	env: ResolvedNeonEnv;
	/** The env-var keys whose values come from a credential that this call created. */
	created: string[];
	/** Set when the API reports no base URL for a requested Auth URL, as for older integrations. */
	unreportedAuth?: { jwksUrl: string };
};

export type FetchEnvKeysOptions = FetchEnvOptions & {
	/** Defaults to `declared`. See {@link FunctionHostSuffixMode}. */
	functionHostSuffix?: FunctionHostSuffixMode;
	/**
	 * Keys to skip even when {@link fetchEnvKeys} is unscoped (`keys === null`).
	 * {@link fetchEnvReusingSecrets} uses this to keep already-verified secrets
	 * without converting an unscoped fetch into a static policy-key list.
	 */
	omitKeys?: readonly string[];
	/**
	 * How a pull treats Realtime. It fails when a change is still pending after `timeoutMs`,
	 * and with `optional`, leaves out the variables when the change turns Realtime off.
	 */
	realtime?: { timeoutMs: number; optional: boolean };
	/** Secrets the caller holds, by env source. The first whose credential works is kept. */
	saved?: readonly SavedSecrets[];
	/** `false` fails instead of creating a credential when no existing one can be read. */
	createCredentials?: boolean;
	/** Called instead of failing for a service without a credential. Its secrets are left out. */
	onCredentialError?: OnCredentialError;
};

export type OnCredentialError = (
	service: "storage" | "aiGateway",
	error: unknown,
) => void;

/** The secrets of a branch's credentials as persisted in an env source. Empty means absent. */
export type SavedSecrets = {
	accessKeyId: string;
	secretAccessKey: string;
	apiToken: string;
};

/**
 * `policy` is the {@link resolveBranchPolicy} result for this same `config` and branch, when
 * the caller already has it.
 */
export async function fetchEnvKeysState(
	config: Config,
	options: FetchEnvKeysOptions,
	keys: readonly string[] | null,
	policy?: BranchPolicy,
): Promise<FetchEnvKeysState> {
	const api = options.api ?? createApiFromOptions(options);
	const projectId = options.projectId;
	const { branch, desired } =
		policy ?? (await resolveBranchPolicy(config, options, api));

	const selection = keys ? new Set<string>(keys) : null;
	const omitted = new Set(options.omitKeys ?? []);
	const wants = (key: string): boolean =>
		!omitted.has(key) && (selection === null || selection.has(key));

	const result: ResolvedNeonEnv = {};
	const K = NEON_ENV_VAR_KEYS;
	const wantsPooled = wants(K.postgres.databaseUrl);
	const wantsUnpooled = wants(K.postgres.databaseUrlUnpooled);
	const wantsAuth =
		desired.authEnabled && (wants(K.auth.baseUrl) || wants(K.auth.jwksUrl));
	const wantsDataApi = desired.dataApiEnabled && wants(K.dataApi.url);
	const realtimeEnabled = desired.realtimePolicy === "enabled";
	const wantsRealtime =
		realtimeEnabled && (wants(K.realtime.url) || wants(K.realtime.secret));
	const gatewayEnabled = desired.preview?.aiGatewayEnabled ?? false;
	const wantsFunctionHostSuffix =
		wants(K.branch.functionHostSuffix) &&
		(selection !== null ||
			options.functionHostSuffix === "always" ||
			(desired.preview?.functions.length ?? 0) > 0);
	const storageEnabled = (desired.preview?.buckets.length ?? 0) > 0;
	const wantsStorage =
		storageEnabled &&
		(wants(K.storage.accessKeyId) ||
			wants(K.storage.secretAccessKey) ||
			wants(K.storage.endpoint) ||
			wants(K.storage.region));
	const needsUnpooled =
		wantsUnpooled || (gatewayEnabled && wants(K.aiGateway.baseUrl));
	const needsConnectionTarget = wantsPooled || needsUnpooled;
	// These depend on nothing below, so they start now; each is awaited where its result is
	// used, so an error from an earlier read is still the one reported. The function host
	// suffix reuses a connection URI's host when one is fetched anyway; otherwise it reads the
	// branch's compute endpoint, so a functions-only pull needs no role or database.
	const storageRead = wantsStorage
		? started(() => api.getProjectBranchStorage(projectId, branch.id))
		: null;
	const endpointsRead =
		wantsFunctionHostSuffix && !needsConnectionTarget
			? started(() => api.listEndpoints(projectId))
			: null;
	const needsDatabase = needsConnectionTarget || wantsDataApi;
	const [roles, databases] = await Promise.all([
		needsConnectionTarget
			? api.listBranchRoles(projectId, branch.id)
			: Promise.resolve([]),
		needsDatabase
			? api.listBranchDatabases(projectId, branch.id)
			: Promise.resolve([]),
	]);

	const databaseName = needsDatabase
		? pickDatabaseName(databases, branch, options.databaseName)
		: null;
	const connectionTarget = needsConnectionTarget
		? {
				roleName: pickRoleName(roles, branch, options.roleName),
				databaseName: requiredValue(
					databaseName,
					"database for a selected connection URI",
				),
			}
		: null;
	const getConnectionUri = (pooled: boolean) => {
		const target = requiredValue(
			connectionTarget,
			"role and database for a selected connection URI",
		);
		return api.getConnectionUri(projectId, {
			branchId: branch.id,
			...target,
			pooled,
		});
	};

	// Fetch only what the selected keys depend on. The direct Postgres URI also derives the
	// AI Gateway host, while Auth, storage, branch identity, and gateway tokens need no
	// Postgres metadata. Auth key fields are only returned at integration creation time; for
	// Better Auth they may legitimately be empty, so they can come back as empty strings.
	const [pooled, unpooled, authSnapshot, dataApiSnapshot] = await Promise.all(
		[
			wantsPooled ? getConnectionUri(true) : Promise.resolve(null),
			needsUnpooled ? getConnectionUri(false) : Promise.resolve(null),
			wantsAuth
				? api.getNeonAuth(projectId, branch.id)
				: Promise.resolve(null),
			wantsDataApi
				? api.getNeonDataApi(
						projectId,
						branch.id,
						requiredValue(
							databaseName,
							"database for the selected Data API URL",
						),
					)
				: Promise.resolve(null),
		],
	);

	const postgres: Partial<NeonPostgresEnv> = {};
	if (wantsPooled) {
		postgres.databaseUrl = requiredValue(
			pooled,
			"pooled connection URI response",
		).uri;
	}
	if (wantsUnpooled) {
		postgres.databaseUrlUnpooled = requiredValue(
			unpooled,
			"direct connection URI response",
		).uri;
	}
	if (Object.keys(postgres).length > 0) result.postgres = postgres;

	// Branch identity and function routing, mirroring what the Functions runtime injects on
	// every branch, so local dev (`neon dev` / `neon-env run` / `env pull`) matches it.
	if (wants(K.branch.name) || wants(K.branch.id) || wantsFunctionHostSuffix) {
		const branchEnv: Partial<NeonBranchEnv> = {};
		if (wants(K.branch.name)) branchEnv.name = branch.name;
		if (wants(K.branch.id)) branchEnv.id = branch.id;
		if (wantsFunctionHostSuffix) {
			const connectionUri = unpooled?.uri ?? pooled?.uri;
			const computeHost =
				connectionUri !== undefined
					? new URL(connectionUri).hostname
					: branchComputeHost(
							await requiredValue(
								endpointsRead,
								"branch endpoint list",
							),
							branch,
						);
			branchEnv.functionHostSuffix = functionHostSuffix(computeHost);
		}
		result.branch = branchEnv;
	}

	let unreportedAuth: FetchEnvKeysState["unreportedAuth"];
	if (wantsAuth) {
		if (!authSnapshot) {
			throw new PlatformError(
				ErrorCode.NotFound,
				[
					`fetchEnv: branch policy enables auth but no Neon Auth integration is enabled on branch ${branch.name} (${branch.id}).`,
					"Enable it via `apply(config, { projectId, branchId })` (or `npx neon …`), in the Neon Console — then re-run fetchEnv. Or return auth.enabled=false.",
				].join(" "),
				{
					details: { projectId, branchId: branch.id },
				},
			);
		}
		const auth: Partial<NeonAuthEnv> = {};
		if (wants(K.auth.baseUrl)) {
			auth.baseUrl = authSnapshot.baseUrl ?? "";
			if (!authSnapshot.baseUrl) {
				unreportedAuth = { jwksUrl: authSnapshot.jwksUrl };
			}
		}
		if (wants(K.auth.jwksUrl)) auth.jwksUrl = authSnapshot.jwksUrl ?? "";
		result.auth = auth;
	}

	if (wantsDataApi) {
		if (!dataApiSnapshot) {
			const selectedDatabase = requiredValue(
				databaseName,
				"database for the selected Data API URL",
			);
			throw new PlatformError(
				ErrorCode.NotFound,
				[
					`fetchEnv: branch policy enables dataApi but no Data API integration is enabled on branch ${branch.name} (${branch.id}) database ${selectedDatabase}.`,
					"Enable it via `apply(config, { projectId, branchId })` or in the Neon Console — then re-run fetchEnv. Or return dataApi.enabled=false.",
				].join(" "),
				{
					details: {
						projectId,
						branchId: branch.id,
						databaseName: selectedDatabase,
					},
				},
			);
		}
		result.dataApi = { url: dataApiSnapshot.url } satisfies NeonDataApiEnv;
	}

	if (wantsRealtime) {
		const realtime = await resolveRealtimeEnv({
			api,
			projectId,
			branch,
			wantsUrl: wants(K.realtime.url),
			wantsSecret: wants(K.realtime.secret),
			timeoutMs: options.realtime?.timeoutMs ?? Number.POSITIVE_INFINITY,
			optional: options.realtime?.optional ?? false,
		});
		const realtimeEnv: Partial<NeonRealtimeEnv> = {};
		if (wants(K.realtime.url)) {
			realtimeEnv.url = requiredValue(
				realtime.url,
				"endpoint URL for enabled Realtime",
			);
		}
		if (wants(K.realtime.secret)) {
			realtimeEnv.secret = requiredValue(
				realtime.secret,
				"shared secret for enabled Realtime",
			);
		}
		result.realtime = realtimeEnv;
	}

	// Object storage + AI Gateway (Preview). Platform defaults back these when the region
	// has them; functions never force a credential. None of this runs when the policy enables
	// neither, so the Postgres / Auth / Data API path never touches the credentials/storage
	// endpoints (and keeps working where those endpoints do not exist).
	const wantsGateway =
		gatewayEnabled &&
		(wants(K.aiGateway.apiKey) || wants(K.aiGateway.baseUrl));
	// A credential is revealed (or minted as a fallback) only for its *secrets*. The endpoint, region and gateway host
	// are plain branch metadata, so selecting only those touches no credential at all — which
	// is how a caller holding valid secrets refreshes the rest without issuing a new one.
	const wantsStorageCredential =
		storageEnabled &&
		(wants(K.storage.accessKeyId) || wants(K.storage.secretAccessKey));
	const wantsGatewayCredential = gatewayEnabled && wants(K.aiGateway.apiKey);
	const wantsCredential = wantsStorageCredential || wantsGatewayCredential;
	let created: string[] = [];

	if (wantsStorage || wantsGateway) {
		// Read the branch's storage settings *before* minting: a policy that declares buckets
		// on a branch without storage has to fail without having spent a credential on a
		// resolve that cannot succeed.
		let storage: NeonBranchStorageSnapshot | null = null;
		if (wantsStorage) {
			storage = await requiredValue(storageRead, "storage read");
			if (!storage) {
				throw new PlatformError(
					ErrorCode.NotFound,
					[
						`fetchEnv: branch policy declares object storage (buckets) but storage is not enabled on branch ${branch.name} (${branch.id}).`,
						"Enable it via `apply(config, { projectId, branchId })` (or in the Neon Console) — then re-run fetchEnv. Or remove buckets.",
					].join(" "),
					{ details: { projectId, branchId: branch.id } },
				);
			}
		}

		const secrets = wantsCredential
			? await resolveBranchCredentialSecrets({
					api,
					projectId,
					branchId: branch.id,
					branchName: branch.name,
					saved: options.saved ?? [],
					create: options.createCredentials ?? true,
					onError: options.onCredentialError,
					scopes: previewCredentialScopes(desired.preview, {
						storage: wantsStorageCredential,
						aiGateway: wantsGatewayCredential,
					}),
				})
			: null;
		if (secrets) created = secrets.created;

		if (storage) {
			const storageEnv: Partial<NeonStorageEnv> = {};
			if (secrets?.accessKeyId && wants(K.storage.accessKeyId)) {
				storageEnv.accessKeyId = secrets.accessKeyId;
			}
			if (secrets?.secretAccessKey && wants(K.storage.secretAccessKey)) {
				storageEnv.secretAccessKey = secrets.secretAccessKey;
			}
			if (wants(K.storage.endpoint)) {
				storageEnv.endpoint = storage.s3Endpoint;
			}
			if (wants(K.storage.region)) storageEnv.region = storage.region;
			result.storage = storageEnv;
		}
		if (wantsGateway) {
			const gateway: Partial<NeonAiGatewayEnv> = {};
			if (secrets?.apiToken && wants(K.aiGateway.apiKey)) {
				gateway.apiKey = secrets.apiToken;
			}
			if (wants(K.aiGateway.baseUrl)) {
				// Bare branch-scoped gateway host derived from the branch's connection URI —
				// not the control-plane API origin (which doesn't serve the gateway). Clients
				// append the dialect route (/v1, /openai/v1, /anthropic/v1) themselves.
				gateway.baseUrl = aiGatewayBaseUrl(
					branch.id,
					requiredValue(
						unpooled,
						"direct connection URI for the selected AI Gateway base URL",
					).uri,
				);
			}
			result.aiGateway = gateway;
		}
	}

	return {
		env: result,
		created,
		...(unreportedAuth ? { unreportedAuth } : {}),
	};
}

export type BranchPolicy = {
	branch: NeonBranchSnapshot;
	desired: ReturnType<typeof resolveConfig>;
};

/**
 * Resolve the target branch and evaluate the policy against it — the first thing any
 * branch-scoped operation needs. Shared by {@link fetchEnv} and {@link fetchEnvReusingSecrets}
 * so the two agree on which branch they're talking about and what it has enabled.
 */
export async function resolveBranchPolicy(
	config: Config,
	options: Pick<FetchEnvOptions, "projectId" | "branch" | "branchId">,
	api: NeonApi,
	/** The target branch, when the caller listed it already. */
	resolved?: NeonBranchSnapshot,
): Promise<BranchPolicy> {
	const branch = resolved ?? (await listAndResolveBranch(options, api));
	const desired = resolveConfig(withoutOriginsFunction(config), {
		name: branch.name,
		id: branch.id,
		exists: true,
		...(branch.parentId ? { parentId: branch.parentId } : {}),
		isDefault: branch.isDefault,
		isProtected: branch.protected,
		...(branch.expiresAt ? { expiresAt: branch.expiresAt } : {}),
	});
	return { branch, desired };
}

async function listAndResolveBranch(
	options: Pick<FetchEnvOptions, "projectId" | "branch" | "branchId">,
	api: NeonApi,
): Promise<NeonBranchSnapshot> {
	const projectId = options.projectId;
	const branches = await api.listBranches(projectId);
	if (branches.length === 0) {
		throw new PlatformError(
			ErrorCode.BranchNotFound,
			[
				`fetchEnv: project ${projectId} has no branches.`,
				"Deploy your neon.ts policy (or create a branch) first, or pick a different project id.",
			].join(" "),
			{ details: { projectId } },
		);
	}

	const branchRef = options.branch ?? options.branchId;
	if (!branchRef) {
		throw new PlatformError(
			ErrorCode.BranchNotFound,
			[
				"fetchEnv: no branch provided.",
				"Pass `branch` with a branch name (e.g. `main`) or id (`br-…`).",
			].join(" "),
			{ details: { projectId } },
		);
	}
	return resolveBranch(branchRef, branches);
}

/**
 * Scopes a minted fallback credential should carry. Only object storage and the AI Gateway
 * *require* secrets; functions never force a credential. `functions:invoke` rides along only
 * when this path still has to mint (defaults already cover storage and the gateway).
 */
export function previewCredentialScopes(
	preview: ResolvedPreviewConfig | undefined,
	selected?: { storage: boolean; aiGateway: boolean },
): CredentialScope[] {
	if (!preview) return [];
	const storage = preview.buckets.length > 0 && (selected?.storage ?? true);
	const aiGateway = preview.aiGatewayEnabled && (selected?.aiGateway ?? true);
	if (!storage && !aiGateway) return [];
	return deriveCredentialScopes({
		storage,
		aiGateway,
		functions: preview.functions.length > 0,
	});
}

/** The `name` this tool stamps on every credential it mints, so it can recognize its own. */
function credentialName(branchName: string): string {
	return `${CREDENTIAL_NAME_PREFIX}${branchName}`;
}

const CREDENTIAL_NAME_PREFIX = "neon-env ";

/** The env-var keys a branch credential's secrets surface under, in emit order. */
export function credentialEnvKeys(flags: {
	storage: boolean;
	aiGateway: boolean;
}): string[] {
	return [
		...(flags.storage
			? [
					NEON_ENV_VAR_KEYS.storage.accessKeyId,
					NEON_ENV_VAR_KEYS.storage.secretAccessKey,
				]
			: []),
		...(flags.aiGateway ? [NEON_ENV_VAR_KEYS.aiGateway.apiKey] : []),
	];
}

/**
 * Every OS-level env var a resolved branch policy produces, in emit order. Lets a caller
 * subtract the ones it already holds and pass the rest as {@link fetchEnv}'s `keys`, without
 * re-deriving which vars a policy implies.
 */
export function policyEnvKeys(
	desired: ReturnType<typeof resolveConfig>,
): string[] {
	const K = NEON_ENV_VAR_KEYS;
	return [
		K.postgres.databaseUrl,
		K.postgres.databaseUrlUnpooled,
		K.branch.name,
		K.branch.id,
		...((desired.preview?.functions.length ?? 0) > 0
			? [K.branch.functionHostSuffix]
			: []),
		...(desired.authEnabled ? [K.auth.baseUrl, K.auth.jwksUrl] : []),
		...(desired.dataApiEnabled ? [K.dataApi.url] : []),
		...(desired.realtimePolicy === "enabled"
			? [K.realtime.url, K.realtime.secret]
			: []),
		...((desired.preview?.buckets.length ?? 0) > 0
			? [
					K.storage.accessKeyId,
					K.storage.secretAccessKey,
					K.storage.endpoint,
					K.storage.region,
				]
			: []),
		...(desired.preview?.aiGatewayEnabled
			? [K.aiGateway.apiKey, K.aiGateway.baseUrl]
			: []),
	];
}

/** Exact `name` values the credentials list endpoint returns for the platform defaults. */
const DEFAULT_AI_GATEWAY_CREDENTIAL_NAME = "Default AI gateway credential";
const DEFAULT_OBJECT_STORAGE_CREDENTIAL_NAME =
	"Default object storage credential";

/** Whether an issued credential can still be used: not revoked, not past its expiry. */
function isLiveCredential(meta: NeonCredentialMeta, now: number): boolean {
	if (meta.revokedAt !== undefined) return false;
	if (meta.expiresAt === undefined) return true;
	const expiresAt = Date.parse(meta.expiresAt);
	return Number.isNaN(expiresAt) || expiresAt > now;
}

/**
 * The credential id embedded in an AI Gateway token. The API mints them as
 * `nt_live_<tokenIdShort>_<secret>`, and `tokenIdShort` is the public identifier the credentials
 * list reports — so a persisted token names the credential that issued it. Returns `null` for
 * anything not in that shape (a `.env.example` placeholder, a hand-typed value).
 */
function gatewayTokenIdShort(apiToken: string): string | null {
	return /^nt_live_([^_]+)_.+$/.exec(apiToken)?.[1] ?? null;
}

/**
 * Neon answers a reveal with 409 for a credential from before it could show secrets, and with
 * this 403 for one whose AI Gateway policy it manages.
 */
const isSecretWithheld = (error: unknown): boolean =>
	isPlatformError(error) &&
	(error.code === ErrorCode.Conflict ||
		error.details.neonCode === "AIGW_CREDENTIAL_NEON_MANAGED");

/**
 * Resolve secrets for object storage / the AI Gateway. Each comes from the first of these
 * whose secret can be read: the credential the caller holds, the platform default, the ones
 * this tool created, newest first. A branch lists the ones of the branches it was created from too, and
 * they work on it. Only what none of them covers is created. Regions without the credentials
 * endpoint fail at list.
 */
async function resolveBranchCredentialSecrets(args: {
	api: NeonApi;
	projectId: string;
	branchId: string;
	branchName: string;
	scopes: CredentialScope[];
	saved: readonly SavedSecrets[];
	create: boolean;
	onError: OnCredentialError | undefined;
}): Promise<SavedSecrets & { created: string[] }> {
	const { api, projectId, branchId, saved, onError } = args;
	const now = Date.now();
	const listed = started(() => api.listCredentials(projectId, branchId));
	const reveals = new Map<string, Promise<NeonCredentialReveal | null>>();
	/** `null` when Neon can't show the secret, although the credential works. */
	const reveal = (tokenId: string): Promise<NeonCredentialReveal | null> => {
		const known = reveals.get(tokenId);
		if (known) return known;
		const read = api
			.revealCredential(projectId, branchId, tokenId)
			.catch((error: unknown) => {
				if (isSecretWithheld(error)) return null;
				throw error;
			});
		reveals.set(tokenId, read);
		return read;
	};
	const heldBy = {
		storage: (secrets: SavedSecrets, meta: NeonCredentialMeta) =>
			meta.tokenId === secrets.accessKeyId,
		aiGateway: (secrets: SavedSecrets, meta: NeonCredentialMeta) =>
			meta.tokenIdShort === gatewayTokenIdShort(secrets.apiToken),
	};
	const find = async (
		service: "storage" | "aiGateway",
		scopes: readonly CredentialScope[],
		defaultName: string,
		secretOf: (secrets: {
			s3SecretAccessKey: string;
			apiToken: string;
		}) => string,
	): Promise<{ tokenId: string; secret: string } | null> => {
		const usable = (await listed).filter(
			(meta) =>
				isLiveCredential(meta, now) &&
				credentialScopesSatisfied(meta.scopes, scopes),
		);
		const read = async (tokenId: string) => {
			const revealed = await reveal(tokenId);
			return revealed && { tokenId, secret: secretOf(revealed) };
		};
		for (const secrets of saved) {
			const meta = usable.find((one) => heldBy[service](secrets, one));
			if (!meta) continue;
			// Read again, because rotating a credential changes its secret and keeps its id.
			const current = await read(meta.tokenId);
			if (current) return current;
			const secret = secretOf({
				s3SecretAccessKey: secrets.secretAccessKey,
				apiToken: secrets.apiToken,
			});
			if (secret !== "") return { tokenId: meta.tokenId, secret };
		}
		const other = service === "storage" ? "aiGateway" : "storage";
		for (const { tokenId } of [
			...usable.filter(({ name }) => name === defaultName),
			...usable
				.filter(
					({ name, principalType }) =>
						principalType === "user" &&
						name?.startsWith(CREDENTIAL_NAME_PREFIX),
				)
				.sort(
					(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
				),
			// A credential held for the other service can cover this one too.
			...usable.filter((meta) =>
				saved.some((secrets) => heldBy[other](secrets, meta)),
			),
		]) {
			const current = await read(tokenId);
			if (current) return current;
		}
		return null;
	};

	const needsStorage = args.scopes.includes("storage:read");
	const needsGateway = args.scopes.includes("ai_gateway:invoke");
	// The two are independent, so they run together; storage is awaited first so its error is
	// still the one reported when both fail.
	const storageRead = started(async () =>
		needsStorage
			? await find(
					"storage",
					["storage:read", "storage:write"],
					DEFAULT_OBJECT_STORAGE_CREDENTIAL_NAME,
					({ s3SecretAccessKey }) => s3SecretAccessKey,
				)
			: null,
	);
	const gatewayRead = started(async () =>
		needsGateway
			? await find(
					"aiGateway",
					["ai_gateway:invoke"],
					DEFAULT_AI_GATEWAY_CREDENTIAL_NAME,
					({ apiToken }) => apiToken,
				)
			: null,
	);
	const failed = new Set<"storage" | "aiGateway">();
	const orReport = async <T>(
		services: readonly ("storage" | "aiGateway")[],
		result: Promise<T>,
	): Promise<T | null> => {
		try {
			return await result;
		} catch (error) {
			if (!onError) throw error;
			for (const service of services) {
				failed.add(service);
				onError(service, error);
			}
			return null;
		}
	};
	const storage = await orReport(["storage"], storageRead);
	const gateway = await orReport(["aiGateway"], gatewayRead);

	const missing = {
		storage: needsStorage && storage === null && !failed.has("storage"),
		aiGateway: needsGateway && gateway === null && !failed.has("aiGateway"),
	};
	const minted =
		missing.storage || missing.aiGateway
			? await orReport(
					[
						...(missing.storage ? (["storage"] as const) : []),
						...(missing.aiGateway ? (["aiGateway"] as const) : []),
					],
					mintBranchCredential({
						...args,
						scopes: deriveCredentialScopes({
							...missing,
							functions: args.scopes.includes("functions:invoke"),
						}),
					}),
				)
			: null;

	const mintedStorage = missing.storage ? minted : null;
	const mintedGateway = missing.aiGateway ? minted : null;
	return {
		accessKeyId: storage?.tokenId ?? mintedStorage?.accessKeyId ?? "",
		secretAccessKey:
			storage?.secret ?? mintedStorage?.secretAccessKey ?? "",
		apiToken: gateway?.secret ?? mintedGateway?.apiToken ?? "",
		created: minted ? credentialEnvKeys(missing) : [],
	};
}

async function mintBranchCredential(args: {
	api: NeonApi;
	projectId: string;
	branchId: string;
	branchName: string;
	scopes: CredentialScope[];
	create: boolean;
}): Promise<SavedSecrets> {
	if (!args.create) {
		throw new PlatformError(
			ErrorCode.NotFound,
			`Branch ${args.branchName} (${args.branchId}) has no credential for ${args.scopes.join(", ")} that can be read.`,
			{ details: { branchId: args.branchId } },
		);
	}
	const minted = await args.api.createCredential(
		args.projectId,
		args.branchId,
		{
			scopes: args.scopes,
			principalType: "user",
			name: credentialName(args.branchName),
		},
	);
	return {
		// The storage gateway authenticates against the full token id (e.g.
		// `nak_live_…`), not the short token id — using the short id yields
		// `InvalidAccessKeyId` on every S3 request.
		accessKeyId: minted.tokenId,
		secretAccessKey: minted.s3SecretAccessKey,
		apiToken: minted.apiToken,
	};
}

/**
 * The AI Gateway is a **branch-scoped host** — `<branchId>-api.ai.<host-suffix>` — NOT the
 * control-plane API origin. Derive the suffix from the branch's own Postgres connection host
 * by dropping only the endpoint label (the first segment) and keeping everything after it,
 * including any infra cell prefix (`c-N.`): a connection host of
 * `ep-x.c-3.us-east-2.aws.neon.tech` yields the gateway host
 * `<branchId>-api.ai.c-3.us-east-2.aws.neon.tech`. The cell prefix is **load-bearing** —
 * the gateway is cell-routed, so dropping `c-N.` resolves to the wrong (or no) host.
 *
 * Function invocation URLs use the same suffix: `<branchId>-<slug>.compute.<suffix>`.
 */
function connectionHostSuffix(connectionUri: string): string {
	let connectionHost = "";
	try {
		connectionHost = new URL(connectionUri).hostname;
	} catch {
		connectionHost = "";
	}
	// Drop the endpoint label (first segment, e.g. `ep-x` / `ep-x-pooler`), keeping the rest
	// of the host verbatim — including any infra cell prefix (`c-N.`) cell-routed hosts use:
	// `[c-N.]<region>.<cloud>.neon.<tld>`.
	return connectionHost.split(".").slice(1).join(".");
}

function aiGatewayHost(branchId: string, connectionUri: string): string {
	return `${branchId}-api.ai.${connectionHostSuffix(connectionUri)}`;
}

/**
 * `NEON_FUNCTION_HOST_SUFFIX` from a compute host: the endpoint label is replaced by
 * `compute`, as the Functions runtime does (`.compute.c-2.us-east-2.aws.neon.tech`).
 */
function functionHostSuffix(computeHost: string): string {
	const suffix = computeHost.split(".").slice(1).join(".");
	if (suffix === "") {
		throw new Error(
			`fetchEnv: cannot derive NEON_FUNCTION_HOST_SUFFIX from compute host ${JSON.stringify(computeHost)}.`,
		);
	}
	return `.compute.${suffix}`;
}

/** The branch's read-write compute host, else its first compute host. */
function branchComputeHost(
	endpoints: readonly NeonEndpointSnapshot[],
	branch: NeonBranchSnapshot,
): string {
	const own = endpoints.filter((endpoint) => endpoint.branchId === branch.id);
	const endpoint =
		own.find((candidate) => candidate.type === "read_write") ?? own[0];
	if (!endpoint?.host) {
		throw new PlatformError(
			ErrorCode.NotFound,
			`fetchEnv: branch ${branch.name} (${branch.id}) has no compute endpoint, so NEON_FUNCTION_HOST_SUFFIX cannot be derived. Add a compute to the branch, then re-run.`,
			{ details: { branchId: branch.id } },
		);
	}
	return endpoint.host;
}

/** The AI Gateway's bare base URL (`NEON_AI_GATEWAY_BASE_URL`) on the branch gateway host. */
function aiGatewayBaseUrl(branchId: string, connectionUri: string): string {
	return `https://${aiGatewayHost(branchId, connectionUri)}`;
}

export function createApiFromOptions(options: FetchEnvOptions): NeonApi {
	return createNeonApiFromOptions("fetchEnv", {
		...(options.apiKey ? { apiKey: options.apiKey } : {}),
		...(options.apiHost ? { apiHost: options.apiHost } : {}),
	});
}

/**
 * Resolve a branch ref — a name or an id — to a concrete branch. Matches by id first
 * (exact `br-…`), then by name; both are unique within a project, so the lookup is
 * unambiguous. This lets `.neon` files written by `neonctl` (which pin the branch *name*)
 * and explicit `br-…` ids both work.
 */
function resolveBranch(
	branch: string,
	branches: NeonBranchSnapshot[],
): NeonBranchSnapshot {
	const match =
		branches.find((b) => b.id === branch) ??
		branches.find((b) => b.name === branch);
	if (match) return match;
	throw new PlatformError(
		ErrorCode.BranchNotFound,
		[
			`fetchEnv: branch ${JSON.stringify(branch)} not found on project (matched by id or name).`,
			`Existing branches: ${branches.map((b) => `${b.name} (${b.id})`).join(", ")}.`,
		].join(" "),
		{
			details: {
				branch,
				available: branches.map((b) => `${b.name} (${b.id})`),
			},
		},
	);
}

function pickRoleName(
	roles: NeonRoleSnapshot[],
	branch: NeonBranchSnapshot,
	requested: string | undefined,
): string {
	if (requested) {
		if (!roles.some((r) => r.name === requested)) {
			throw new PlatformError(
				ErrorCode.BranchNotFound,
				[
					`fetchEnv: role "${requested}" not found on branch ${branch.name} (${branch.id}).`,
					`Existing roles: ${roles.map((r) => r.name).join(", ") || "(none)"}.`,
				].join(" "),
				{
					details: {
						branchId: branch.id,
						roleName: requested,
						availableRoles: roles.map((r) => r.name),
					},
				},
			);
		}
		return requested;
	}
	if (roles.length === 0) {
		throw new PlatformError(
			ErrorCode.BranchNotFound,
			[
				`fetchEnv: branch ${branch.name} (${branch.id}) has no roles.`,
				"Create one via the Neon console or pass `roleName` explicitly.",
			].join(" "),
			{ details: { branchId: branch.id } },
		);
	}
	const picked = defaultConnectionRole(roles.map((r) => r.name));
	if (picked) return picked;

	throw new PlatformError(
		ErrorCode.AmbiguousBranchAuth,
		[
			`fetchEnv: branch ${branch.name} (${branch.id}) has ${roles.length} roles and none is "${NEON_DEFAULT_OWNER_ROLE}"; cannot auto-pick.`,
			`Pass \`roleName\` to fetchEnv, or \`--role-name\` to the Neon CLI's \`neon env pull\`. Available: ${roles.map((r) => r.name).join(", ")}.`,
		].join(" "),
		{
			details: {
				branchId: branch.id,
				availableRoles: roles.map((r) => r.name),
			},
		},
	);
}

function pickDatabaseName(
	databases: NeonDatabaseSnapshot[],
	branch: NeonBranchSnapshot,
	requested: string | undefined,
): string {
	if (requested) {
		if (!databases.some((d) => d.name === requested)) {
			throw new PlatformError(
				ErrorCode.BranchNotFound,
				[
					`fetchEnv: database "${requested}" not found on branch ${branch.name} (${branch.id}).`,
					`Existing databases: ${databases.map((d) => d.name).join(", ") || "(none)"}.`,
				].join(" "),
				{
					details: {
						branchId: branch.id,
						databaseName: requested,
						availableDatabases: databases.map((d) => d.name),
					},
				},
			);
		}
		return requested;
	}
	if (databases.length === 0) {
		throw new PlatformError(
			ErrorCode.BranchNotFound,
			[
				`fetchEnv: branch ${branch.name} (${branch.id}) has no databases.`,
				"Create one via the Neon console or pass `databaseName` explicitly.",
			].join(" "),
			{ details: { branchId: branch.id } },
		);
	}

	// Prefer Neon's default `neondb`. On the common "added a second database" branch this
	// auto-picks it, so a lone or `neondb`-including branch resolves without asking.
	const neondb = databases.find((d) => d.name === NEON_DEFAULT_DATABASE);
	if (neondb) return neondb.name;

	if (databases.length === 1) return databases[0].name;

	// Several databases and no `neondb` to fall back on. Auto-picking any of them would be
	// perceived as random and is bad DX, so fail loudly and let the caller disambiguate.
	throw new PlatformError(
		ErrorCode.AmbiguousBranchAuth,
		[
			`fetchEnv: branch ${branch.name} (${branch.id}) has ${databases.length} databases and none is named "${NEON_DEFAULT_DATABASE}"; cannot auto-pick.`,
			`Rename one to "${NEON_DEFAULT_DATABASE}" or keep a single database on the branch (or, when calling fetchEnv directly, pass \`databaseName\`). Available: ${databases.map((d) => d.name).join(", ")}.`,
		].join(" "),
		{
			details: {
				branchId: branch.id,
				availableDatabases: databases.map((d) => d.name),
			},
		},
	);
}

// ───────────────────────── env-var mapping helpers ─────────────────────────

/**
 * Project a fully-resolved {@link NeonEnv} into the OS-level `{ KEY: value }` pairs used
 * for cross-process transport. Named after the web-platform `.entries()` convention
 * (`URLSearchParams` / `Headers` / `FormData`); returns a `Record` rather than an
 * iterator of tuples since that's the shape env injection needs (wrap with
 * `Object.entries(...)` if you want literal `[key, value]` pairs). Used by `neon-env run`
 * to inject the vars into a subprocess's `process.env`.
 *
 * Walks the value at runtime so it works for any `NeonEnv<C>` regardless of which
 * conditional namespaces are present.
 */
export function toEntries(env: ResolvedNeonEnv): Record<string, string> {
	const out: Record<string, string> = {};
	const put = (key: string, value: string | undefined): void => {
		if (value !== undefined) out[key] = value;
	};
	const K = NEON_ENV_VAR_KEYS;
	put(K.postgres.databaseUrl, env.postgres?.databaseUrl);
	put(K.postgres.databaseUrlUnpooled, env.postgres?.databaseUrlUnpooled);
	put(K.branch.name, env.branch?.name);
	put(K.branch.id, env.branch?.id);
	put(K.branch.functionHostSuffix, env.branch?.functionHostSuffix);
	put(K.auth.baseUrl, env.auth?.baseUrl);
	put(K.auth.jwksUrl, env.auth?.jwksUrl);
	put(K.dataApi.url, env.dataApi?.url);
	put(K.realtime.url, env.realtime?.url);
	put(K.realtime.secret, env.realtime?.secret);
	put(K.storage.accessKeyId, env.storage?.accessKeyId);
	put(K.storage.secretAccessKey, env.storage?.secretAccessKey);
	put(K.storage.endpoint, env.storage?.endpoint);
	put(K.storage.region, env.storage?.region);
	// Neon-branded gateway vars only: the bearer and the bare branch gateway host
	// (scheme://host, no path) — the @neon/ai-sdk-provider appends the dialect route
	// (/v1, /openai/v1, /anthropic/v1) itself (https://github.com/vercel/ai/pull/15997).
	put(K.aiGateway.apiKey, env.aiGateway?.apiKey);
	put(K.aiGateway.baseUrl, env.aiGateway?.baseUrl);
	return out;
}

/**
 * Any resolved env {@link toEntries} can project: a full {@link NeonEnv}, or the narrowed
 * result of a `keys`-filtered {@link fetchEnv} / {@link parseEnv} call. Every namespace and
 * property is optional so a filtered result — which legitimately carries only what was asked
 * for — projects to exactly the vars it holds instead of failing to type-check.
 */
export type ResolvedNeonEnv = {
	[N in keyof NamespaceEnv]?: Partial<NamespaceEnv[N]>;
};
