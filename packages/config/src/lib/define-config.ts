import {
	authoredFunctionTuning,
	mergeAuthoredPreview,
} from "./authored-services.js";
import { normalizeCustomDomain } from "./custom-domain.js";
import { parseBranchTtl } from "./duration.js";
import { ConfigValidationError } from "./errors.js";
import { normalizeExternalPackage } from "./external-packages.js";
import { DEFAULT_PYTHON_ENTRYPOINT } from "./function-entries.js";
import { splitFunctionEnv } from "./function-env.js";
import {
	authConfigSchema,
	branchTuningSchema,
	configInputSchema,
	configInputUnknownKeyHints,
	envFilesSchema,
	formatZodIssues,
	realtimeAllowedOriginsSchema,
} from "./schema.js";
import type {
	AuthInput,
	BranchTarget,
	BranchTuning,
	BranchTuningFn,
	BucketDef,
	Config,
	DataApiInput,
	DataApiSettings,
	EnvFilesFn,
	ExperimentalInput,
	FunctionDef,
	FunctionTriggerDef,
	FunctionTuning,
	PreviewInput,
	RealtimeAllowedOriginsFn,
	RealtimeConfig,
	RealtimeInput,
	ResolvedBranchConfig,
	ResolvedDataApiConfig,
	ResolvedFunctionConfig,
	ResolvedFunctionTrigger,
	ResolvedPreviewConfig,
	ServiceEnabled,
	ServiceToggleInput,
} from "./types.js";

/** Default deploy parameters applied to functions that omit them in `neon.ts`. */
const DEFAULT_FUNCTION_RUNTIME = "nodejs24" as const;

const DEFAULT_FUNCTION_BUNDLER = "esbuild" as const;

const REGION_PREFIX = /^(aws|azure|gcp)-/;

/**
 * Whether a `dataApi` toggle is **enabled and verified by Neon Auth** at the type level: it is
 * on (see {@link ServiceEnabled}) and not the explicit `authProvider: "external"` variant
 * (so the default / `"neon"` provider). This is the case that requires top-level Neon Auth.
 */
type DataApiUsesNeonAuth<DataApi> =
	ServiceEnabled<DataApi> extends true
		? [DataApi] extends [{ authProvider: "external" }]
			? false
			: true
		: false;

/**
 * Human-readable hint surfaced as the **expected type** of `dataApi` when a Neon-Auth Data
 * API is declared without Neon Auth enabled (see {@link DataApiField}). TypeScript prints the
 * offending value against this string literal — `Type 'true' is not assignable to type
 * '…requires `auth: true`…'` — which points straight at the fix, instead of the opaque
 * `Type 'true' is not assignable to type 'never'` an intersection guard produces.
 *
 * It documents **both** fixes: enabling Neon Auth (`auth: true`), and running the Data API
 * *without* Neon Auth by verifying a third-party IdP (`authProvider: 'external'` + `jwksUrl`).
 */
// Exported (type-only) for the type tests in `define-config.test-d.ts`; intentionally not
// re-exported from `v1.ts` / `index.ts`, so it stays an internal implementation detail.
export type NeonAuthRequiredHint =
	"`dataApi` with Neon Auth (the default `authProvider: 'neon'`) requires Neon Auth, so add `auth: true`. To enable the Data API WITHOUT Neon Auth, verify a third-party IdP instead: `dataApi: { authProvider: 'external', jwksUrl: 'https://your-idp/.well-known/jwks.json' }`";

/**
 * Static cross-field guard for {@link defineConfig}, expressed as the **type of the `dataApi`
 * field** rather than an intersected requirement on `auth`.
 *
 * - A Neon-Auth Data API (`authProvider: "neon"`, the default) with top-level `auth` enabled,
 *   or any external Data API: the field keeps its normal `DataApi & DataApiInput` type (the
 *   `& DataApiInput` preserves member autocomplete; the `const DataApi` still types the
 *   returned {@link Config}).
 * - A Neon-Auth Data API **without** `auth` enabled: the field's expected type collapses to
 *   the {@link NeonAuthRequiredHint} message, so the author sees the rule (and the two fixes)
 *   right on the `dataApi` value.
 *
 * The runtime `superRefine` in {@link configInputSchema} enforces the same invariant for
 * non-typed (plain-JS) callers, so the behavior is identical — only the type-level message
 * changes.
 */
// Exported (type-only) for the type tests in `define-config.test-d.ts`; intentionally not
// re-exported from `v1.ts` / `index.ts`, so it stays an internal implementation detail.
export type DataApiField<Auth, DataApi> =
	DataApiUsesNeonAuth<DataApi> extends true
		? ServiceEnabled<Auth> extends true
			? DataApi & DataApiInput
			: NeonAuthRequiredHint
		: DataApi & DataApiInput;

/**
 * Autocomplete bridge for the nested `preview.functions` / `preview.buckets` slug objects.
 *
 * {@link PreviewInput} types those records with a string index signature
 * (`Record<string, FunctionDef>` / `Record<string, BucketDef>`). When `defineConfig` infers
 * `const Preview`, every authored slug becomes a **named** property on the inferred literal
 * (e.g. `{ hello: { name; source } }`), and a named property **shadows** the index signature
 * when the editor computes the contextual type of that slug's value — so the rest of
 * {@link FunctionDef} / {@link BucketDef} (`env`, `dev`, `access`, …) never surfaces as
 * completions inside `hello: { … }` / `uploads: { … }`.
 *
 * Re-declaring each inferred slug's value as `FunctionDef` / `BucketDef` (a *named* member, via
 * a mapped type over the already-inferred keys) puts those members back onto the contextual
 * type without going through an index signature, which restores autocomplete. Intersected with
 * `Preview & PreviewInput` it neither widens what is accepted (the values were already
 * `FunctionDef` / `BucketDef`) nor perturbs the inferred `const Preview` — so slug inference for
 * `BranchTuningFn<Preview>` and the returned {@link Config} is unchanged.
 */
type PreviewAutocomplete<Preview> = (Preview extends { functions: infer F }
	? { functions: { [Slug in keyof F]: FunctionDef } }
	: unknown) &
	(Preview extends { buckets: infer B }
		? { buckets: { [Name in keyof B]: BucketDef } }
		: unknown);

/**
 * The type of the `preview` field. TypeScript first checks the field, and types the parameter of
 * `realtime.allowedOrigins: (branch) => …`, while `Preview` is still `undefined`. The first case
 * is for that step: `undefined & PreviewInput` is `never`, which makes `branch` an implicit
 * `any`. It accepts only a `preview` with that function, so written-out type arguments that
 * leave `Preview` undefined still can't pass another one.
 */
type PreviewField<Preview> = [Preview] extends [undefined]
	?
			| (PreviewInput & {
					realtime: { allowedOrigins: RealtimeAllowedOriginsFn };
			  })
			| undefined
	: Preview & PreviewInput & PreviewAutocomplete<Preview>;

type FunctionsAutocomplete<Functions> =
	Functions extends Record<string, unknown>
		? { [Slug in keyof Functions]: FunctionDef }
		: unknown;

type BucketsAutocomplete<Buckets> =
	Buckets extends Record<string, unknown>
		? { [Name in keyof Buckets]: BucketDef }
		: unknown;

/**
 * Validate and freeze a Neon branch policy.
 *
 * Used at the top of `neon.ts`:
 * ```ts
 * import { defineConfig } from "@neon/config/v1";
 *
 * export default defineConfig({
 *   preview: {
 *     realtime: { allowedOrigins: ["https://app.example.com"] },
 *   },
 *   auth: true,
 *   functions: {
 *     hello: { name: "Hello", source: "./functions/hello.ts", dev: { port: 8787 } },
 *   },
 *   branch: (branch) => ({ protected: branch.name === "main" }),
 * });
 * ```
 *
 * The policy is split into a **static** existential set (`preview.realtime`, top-level `auth` /
 * `dataApi` / `aiGateway` / `search` / `functions` / `buckets` / `triggers`, plus the deprecated
 * aliases under `preview`) and a
 * **dynamic** per-branch `branch` closure. The static half determines which secrets exist —
 * so `NeonEnv<typeof config>` and `parseEnv` are exact — while the closure can only *tune*
 * a branch (lifecycle, compute, per-function deploy settings), never change what exists.
 *
 * The `branch` callback receives a read-only {@link BranchTarget} descriptor of the branch
 * being decided for (not a live handle); switch on its facts (`branch.name`,
 * `branch.isDefault`, `branch.exists`, …) and **return** the desired tuning. It runs in two
 * modes: against an existing branch (fields populated from Neon) and during pre-create
 * evaluation (`exists: false`, `id` undefined).
 *
 * Pure: no I/O, no side effects. The static parts are validated here; the closure's output
 * is validated every time it is evaluated so errors point at the concrete branch target.
 */
export function defineConfig<
	const Auth extends AuthInput | undefined = undefined,
	const DataApi extends DataApiInput | undefined = undefined,
	const Preview extends PreviewInput | undefined = undefined,
	const Functions extends Record<string, FunctionDef> | undefined = undefined,
	const Buckets extends Record<string, BucketDef> | undefined = undefined,
	const AiGateway extends ServiceToggleInput | undefined = undefined,
>(input: {
	// Each field is intersected with its concrete interface (not just typed as the bare
	// generic). The generic alone — e.g. `preview?: Preview` — gives editors no members to
	// complete against in the object-literal position (they see `{} | undefined`), so you
	// lose hints for `aiGateway` / `functions` / `buckets`. `& PreviewInput` restores the
	// full shape for autocomplete while still inferring the `const` literal that types the
	// `branch` closure's slugs (BranchTuningFn<Preview>) and the returned Config.
	auth?: Auth & AuthInput;
	// The `dataApi` field carries the Neon-Auth cross-field guard at the type level (see
	// `DataApiField`): a Neon-Auth Data API without `auth` enabled surfaces a readable hint
	// as the field's expected type instead of collapsing the value to `never`.
	dataApi?: DataApiField<Auth, DataApi>;
	aiGateway?: AiGateway & ServiceToggleInput;
	search?: ServiceToggleInput;
	functions?: Functions &
		Record<string, FunctionDef> &
		FunctionsAutocomplete<Functions>;
	buckets?: Buckets &
		Record<string, BucketDef> &
		BucketsAutocomplete<Buckets>;
	triggers?: Record<string, FunctionTriggerDef>;
	// `& PreviewInput` restores top-level member hints (realtime/aiGateway/functions/buckets);
	// `& PreviewAutocomplete<Preview>` restores hints *inside* each function/bucket slug
	// object (see `PreviewAutocomplete`), which the bare index signature otherwise hides.
	preview?: PreviewField<Preview>;
	branch?: BranchTuningFn<Preview, Functions>;
	envFiles?: readonly string[] | EnvFilesFn;
	// Experimental (unstable) features — currently just lifecycle hooks. Static — carried
	// through onto the returned Config and read by the runtime at `checkout` / `deploy` time.
	// Never evaluated here.
	experimental?: ExperimentalInput;
}): Config<Auth, DataApi, Preview, Functions, Buckets, AiGateway> {
	if (typeof input === "function") {
		throw new ConfigValidationError([
			"defineConfig now expects an object, not a function: `export default defineConfig({ auth: true, functions: { … }, branch: (branch) => ({ … }) })`.",
			"The static services set moved to the top level; per-branch logic moved into the `branch` closure.",
		]);
	}
	if (input === null || typeof input !== "object") {
		throw new ConfigValidationError([
			"defineConfig expects a configuration object: `export default defineConfig({ … })`.",
		]);
	}

	const parsed = configInputSchema.safeParse(input);
	if (!parsed.success) {
		throw new ConfigValidationError(
			formatZodIssues(parsed.error, configInputUnknownKeyHints),
		);
	}

	return Object.freeze({ ...input }) as Config<
		Auth,
		DataApi,
		Preview,
		Functions,
		Buckets,
		AiGateway
	>;
}

/**
 * Evaluate a branch policy for a specific branch target and return a normalized config.
 *
 * Merges the static existential set (services + functions/buckets) with the
 * per-branch tuning returned by the `branch` closure into the same {@link
 * ResolvedBranchConfig} the rest of the runtime (diff / push / fetchEnv) consumes.
 */
export function resolveConfig(
	config: Config,
	branch: BranchTarget,
): ResolvedBranchConfig {
	const tuning = evaluateBranchTuning(config.branch, branch);
	const realtimeInput = config.preview?.realtime;

	const resolved: ResolvedBranchConfig = {
		realtimePolicy:
			realtimeInput === undefined
				? "omitted"
				: isRealtimeEnabled(realtimeInput)
					? "enabled"
					: "disabled",
		searchPolicy:
			config.search === undefined
				? "omitted"
				: isServiceEnabled(config.search)
					? "enabled"
					: "disabled",
		authEnabled: isServiceEnabled(config.auth),
		dataApiEnabled: isDataApiEnabled(config.dataApi),
		dataApiPolicy:
			config.dataApi === undefined
				? "omitted"
				: isDataApiEnabled(config.dataApi)
					? "enabled"
					: "disabled",
	};
	const realtime = resolveRealtime(realtimeInput, branch);
	if (realtime) resolved.realtime = realtime;
	if (typeof config.auth === "object") {
		// Programmatic plan, apply and createBranch callers can pass an object without defineConfig.
		const parsed = authConfigSchema.safeParse(config.auth);
		if (!parsed.success) {
			throw new ConfigValidationError(
				formatZodIssues(parsed.error).map((issue) => `auth.${issue}`),
			);
		}
		const { enabled: _, ...settings } = config.auth;
		if (Object.values(settings).some((value) => value !== undefined)) {
			resolved.authSettings = settings;
		}
	}
	const dataApi = resolveDataApi(config.dataApi);
	if (dataApi) resolved.dataApi = dataApi;
	if (tuning.parent !== undefined) resolved.parent = tuning.parent;
	if (tuning.ttl !== undefined) {
		// `branchTuningSchema` already validated `ttl` with the same `parseBranchTtl`, so
		// this only converts the validated value to seconds — it cannot fail here.
		const parsedTtl = parseBranchTtl(tuning.ttl);
		if (!("error" in parsedTtl)) resolved.ttlSeconds = parsedTtl.seconds;
	}
	if (tuning.protected !== undefined) resolved.protected = tuning.protected;
	if (tuning.postgres?.computeSettings) {
		resolved.postgres = {
			computeSettings: { ...tuning.postgres.computeSettings },
		};
	}

	const preview = resolvePreviewConfig(
		mergeAuthoredPreview(config),
		tuning,
		branch,
	);
	if (preview) resolved.preview = preview;
	const triggers = resolveTriggers(config.triggers);
	if (triggers.length > 0) resolved.triggers = triggers;

	return resolved;
}

/**
 * Run the `branch` closure (when present) for the target and validate its output. The
 * closure is optional — a fully static policy resolves with empty tuning.
 */
function evaluateBranchTuning(
	branchFn: BranchTuningFn | undefined,
	target: BranchTarget,
): BranchTuning {
	if (!branchFn) return {};
	let raw: unknown;
	try {
		raw = branchFn(Object.freeze({ ...target }));
	} catch (cause) {
		throw new ConfigValidationError([
			`Branch policy threw while evaluating branch "${target.name}".`,
			(cause as Error)?.message ?? String(cause),
		]);
	}
	const parsed = branchTuningSchema.safeParse(raw ?? {});
	if (!parsed.success) {
		throw new ConfigValidationError(formatZodIssues(parsed.error));
	}
	return parsed.data as BranchTuning;
}

/**
 * The `envFiles` list for a branch: the static list as written, or what the function form
 * returns for `branch`, validated like a static list. `undefined` when the policy has none.
 */
export function resolveEnvFiles(
	config: Pick<Config, "envFiles">,
	branch: BranchTarget,
): readonly string[] | undefined {
	const envFiles = config.envFiles;
	if (typeof envFiles !== "function") return envFiles;
	let raw: unknown;
	try {
		raw = envFiles(Object.freeze({ ...branch }));
	} catch (cause) {
		throw new ConfigValidationError([
			`envFiles threw while evaluating branch "${branch.name}".`,
			cause instanceof Error ? cause.message : String(cause),
		]);
	}
	const parsed = envFilesSchema.safeParse(raw);
	if (!parsed.success) {
		throw new ConfigValidationError(
			parsed.error.issues.map(
				(issue) =>
					`envFiles${issue.path.map((index) => `[${String(index)}]`).join("")} for branch "${branch.name}": ${issue.code === "too_small" ? "must return at least one file" : issue.message}`,
			),
		);
	}
	return parsed.data;
}

function isServiceEnabled(toggle: ServiceToggleInput | undefined): boolean {
	if (toggle === undefined) return false;
	if (typeof toggle === "boolean") return toggle;
	return toggle.enabled !== false;
}

/** Whether a {@link RealtimeInput} is enabled (present object or `true`). */
function isRealtimeEnabled(input: RealtimeInput | undefined): boolean {
	if (input === undefined) return false;
	if (typeof input === "boolean") return input;
	return true;
}

/** Copy the options from an object-form {@link RealtimeInput}, resolved for `branch`. */
function resolveRealtime(
	input: RealtimeInput | undefined,
	branch: BranchTarget,
): RealtimeConfig | undefined {
	if (typeof input !== "object") return undefined;
	const { allowedOrigins } = input;
	if (allowedOrigins === undefined) return {};
	return {
		allowedOrigins:
			typeof allowedOrigins === "function"
				? evaluateAllowedOrigins(allowedOrigins, branch)
				: [...allowedOrigins],
	};
}

function evaluateAllowedOrigins(
	allowedOrigins: RealtimeAllowedOriginsFn,
	branch: BranchTarget,
): string[] {
	const path = "preview.realtime.allowedOrigins";
	let raw: unknown;
	try {
		raw = allowedOrigins(Object.freeze({ ...branch }));
	} catch (cause) {
		throw new ConfigValidationError([
			`${path} threw while evaluating branch "${branch.name}".`,
			cause instanceof Error ? cause.message : String(cause),
		]);
	}
	if (!Array.isArray(raw)) {
		// Its own rejection would end the process before the error below is reported.
		if (raw instanceof Promise) raw.catch(() => {});
		throw new ConfigValidationError([
			`${path} for branch "${branch.name}": the function must return an array of origins, such as ["https://app.example.com"], got ${
				raw instanceof Promise
					? "a Promise. It can't be async"
					: raw === undefined || raw === null
						? raw
						: `a ${typeof raw}`
			}`,
		]);
	}
	const parsed = realtimeAllowedOriginsSchema.safeParse(raw);
	if (!parsed.success) {
		throw new ConfigValidationError(
			parsed.error.issues.map(
				(issue) =>
					`${path}${issue.path.map((index) => `[${String(index)}]`).join("")} for branch "${branch.name}": ${issue.message}`,
			),
		);
	}
	return parsed.data;
}

/** Whether a {@link DataApiInput} is enabled (present object/`true` unless `enabled: false`). */
function isDataApiEnabled(input: DataApiInput | undefined): boolean {
	if (input === undefined) return false;
	if (typeof input === "boolean") return input;
	return input.enabled !== false;
}

/**
 * Normalize a {@link DataApiInput} into a {@link ResolvedDataApiConfig}, or `undefined` when
 * the Data API is not enabled. `authProvider` defaults to `"neon"`; the external-IdP wiring
 * is carried through only for the `"external"` provider; `settings` is copied with its
 * `undefined` entries dropped so diffing only considers fields the policy actually set.
 */
function resolveDataApi(
	input: DataApiInput | undefined,
): ResolvedDataApiConfig | undefined {
	if (!isDataApiEnabled(input)) return undefined;
	if (typeof input !== "object") {
		// Bare `true`: enabled with Neon Auth and all-default settings.
		return { authProvider: "neon" };
	}
	const authProvider = input.authProvider ?? "neon";
	const resolved: ResolvedDataApiConfig = { authProvider };
	if (authProvider === "external") {
		if (input.jwksUrl !== undefined) resolved.jwksUrl = input.jwksUrl;
		if (input.providerName !== undefined)
			resolved.providerName = input.providerName;
		if (input.jwtAudience !== undefined)
			resolved.jwtAudience = input.jwtAudience;
	}
	const settings = normalizeDataApiSettings(input.settings);
	if (settings) resolved.settings = settings;
	return resolved;
}

/** Copy a {@link DataApiSettings}, dropping `undefined` entries; `undefined` when empty. */
function normalizeDataApiSettings(
	settings: DataApiSettings | undefined,
): DataApiSettings | undefined {
	if (!settings) return undefined;
	const out: DataApiSettings = {};
	for (const [key, value] of Object.entries(settings)) {
		if (value !== undefined) {
			(out as Record<string, unknown>)[key] = value;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalize the static {@link PreviewInput} (merged with per-branch function tuning) into a
 * {@link ResolvedPreviewConfig}. Returns `undefined` when the policy declares no `preview`
 * block so the field can be omitted entirely. Function slugs / bucket names come from the
 * record keys.
 */
function resolvePreviewConfig(
	preview: PreviewInput | undefined,
	tuning: BranchTuning,
	branch: BranchTarget,
): ResolvedPreviewConfig | undefined {
	if (!preview) return undefined;
	const fnTuning = authoredFunctionTuning(tuning);
	const functions: ResolvedFunctionConfig[] = Object.entries(
		preview.functions ?? {},
	).map(([slug, def]) =>
		resolveFunctionConfig(slug, def, fnTuning[slug] ?? {}, branch),
	);
	assertUniqueResolvedCustomDomains(functions);
	const buckets = Object.entries(preview.buckets ?? {}).map(
		([name, def]) => ({
			name,
			access: def.access ?? "private",
		}),
	);
	return {
		functions,
		buckets,
		aiGatewayEnabled: isServiceEnabled(preview.aiGateway),
	};
}

function resolveFunctionConfig(
	slug: string,
	def: FunctionDef,
	tuning: FunctionTuning,
	branch: BranchTarget,
): ResolvedFunctionConfig {
	const customDomains = resolveFunctionCustomDomains(def, tuning, branch);
	const runtime = resolveFunctionRuntime(slug, def, tuning, branch);
	return {
		slug,
		name: def.name ?? slug,
		source: def.source,
		...splitFunctionEnv(def.env),
		runtime,
		...(runtime === "python314"
			? { entrypoint: def.entrypoint ?? DEFAULT_PYTHON_ENTRYPOINT }
			: {}),
		...(def.build !== undefined ? { build: def.build } : {}),
		bundler: def.bundler ?? DEFAULT_FUNCTION_BUNDLER,
		// Normalized only when declared, so a policy without it resolves unchanged and takes
		// the pre-existing bundling path. Both bundlers read it; `neon dev` mirrors it so a
		// local run leaves the same packages unbundled as a deploy.
		...(def.externalPackages
			? {
					externalPackages: def.externalPackages.map(
						normalizeExternalPackage,
					),
				}
			: {}),
		// Passed through untouched (no defaults); only `neon dev` reads it.
		...(def.dev ? { dev: def.dev } : {}),
		...(customDomains !== undefined ? { customDomains } : {}),
	};
}

function resolveTriggers(
	triggers: Record<string, FunctionTriggerDef> | undefined,
): ResolvedFunctionTrigger[] {
	if (!triggers) return [];
	return Object.entries(triggers).map(([name, trigger]) => {
		if (trigger.type === "schedule") {
			return {
				type: "schedule" as const,
				name,
				functionSlug: trigger.function,
				cron: trigger.cron,
				functionPath: trigger.functionPath ?? "/",
				...(trigger.enabled !== undefined
					? { enabled: trigger.enabled }
					: {}),
			};
		}
		return {
			type: "storage_object_created" as const,
			name,
			functionSlug: trigger.function,
			bucketName: trigger.bucket,
			...(trigger.prefix !== undefined ? { prefix: trigger.prefix } : {}),
			functionPath: trigger.functionPath ?? "/",
			...(trigger.enabled !== undefined
				? { enabled: trigger.enabled }
				: {}),
		};
	});
}

function resolveFunctionCustomDomains(
	def: FunctionDef,
	tuning: FunctionTuning,
	branch: BranchTarget,
): string[] | undefined {
	if (tuning.customDomains !== undefined) {
		return tuning.customDomains.map(normalizeCustomDomain);
	}
	// Hostnames are globally unique, so a child checkout 409s if it inherits this list.
	if (def.customDomains !== undefined && branch.isDefault === true) {
		return def.customDomains.map(normalizeCustomDomain);
	}
	return undefined;
}

/**
 * A function's runtime is fixed for its lifetime, so a branch can only restate it. The
 * static `runtime` wins; without one, a branch may still say `nodejs24`, as it always could,
 * but can't make a function Python.
 */
function resolveFunctionRuntime(
	slug: string,
	def: FunctionDef,
	tuning: FunctionTuning,
	branch: BranchTarget,
): ResolvedFunctionConfig["runtime"] {
	if (tuning.runtime !== undefined && def.runtime !== undefined) {
		if (tuning.runtime !== def.runtime) {
			throw new ConfigValidationError([
				`functions.${slug}.runtime: the branch closure sets "${tuning.runtime}" for branch "${branch.name}", but the function's runtime is "${def.runtime}". A branch can't change a function's runtime`,
			]);
		}
	} else if (tuning.runtime === "python314") {
		throw new ConfigValidationError([
			`functions.${slug}.runtime: the branch closure sets "python314" for branch "${branch.name}", but a branch can't change a function's runtime. Set runtime: "python314" on the function itself`,
		]);
	}
	return def.runtime ?? tuning.runtime ?? DEFAULT_FUNCTION_RUNTIME;
}

function assertUniqueResolvedCustomDomains(
	functions: ResolvedFunctionConfig[],
): void {
	const byDomain = new Map<string, string>();
	for (const fn of functions) {
		for (const domain of fn.customDomains ?? []) {
			const prior = byDomain.get(domain);
			if (prior !== undefined) {
				throw new ConfigValidationError([
					`custom domain "${domain}" is used by both function "${prior}" and "${fn.slug}"`,
				]);
			}
			byDomain.set(domain, fn.slug);
		}
	}
}

/**
 * Normalize a region identifier to Neon's `<cloud>-<region>` format. When the user writes
 * `us-east-1` we assume `aws-us-east-1`. Pure helper used by both the validator and the
 * NeonApi adapter.
 */
export function normalizeRegion(region: string): string {
	if (REGION_PREFIX.test(region)) return region;
	return `aws-${region}`;
}
