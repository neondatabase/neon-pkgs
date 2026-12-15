import {
	authoredAiGateway,
	authoredBuckets,
	authoredFunctions,
	type Config,
	createNeonApiFromOptions,
	ErrorCode,
	isPlatformError,
	type LoadedConfig,
	type NeonApi,
	type NeonBranchSnapshot,
	type NeonBucketSnapshot,
	type NeonDataApiSnapshot,
	type NeonRealtimeSnapshot,
	PlatformError,
} from "@neon/config";
import {
	type AppliedChange,
	type PulledBranchConfig,
	plan,
	pullConfig,
} from "@neon/config-runtime";
import {
	NEON_ENV_VAR_KEYS,
	type RealtimePoll,
	realtimePoll,
	settledRealtime,
} from "@neon-internals/env-core/env";
import {
	type CredentialOutcome,
	fetchEnvReusingSecrets,
	type ReusedBranchEnv,
} from "@neon-internals/env-core/reuse-secrets";
import { declaredNeonServices } from "../config_services.js";
import {
	ENV_PULL_SERVICES,
	type EnvPullKey,
	envKeysForSelection,
	serviceForEnvKey,
	servicesForEnvKeys,
} from "../env_services.js";
import { log } from "../log.js";
import type { NeonService } from "../neon_services.js";
import { loadProjectConfig } from "../project.js";
import { getCliName } from "../utils/cli_name.js";
import {
	formatInstallCommand,
	resolvePackageManager,
} from "../utils/package_manager.js";
import { StagingOnlyError } from "../utils/staging.js";

export type DevEnvContext = {
	cwd: string;
	/** The effective `--context-file`; its directory is the project directory. */
	contextFile?: string;
	projectId?: string;
	branchId?: string;
	apiKey?: string;
	/** Neon API base URL. Falls back to `NEON_API_HOST`, then production. */
	apiHost?: string;
	/** Injected NeonApi adapter (tests). Production builds it from `apiKey`. */
	api?: NeonApi;
	/**
	 * Env source layered under `process.env` when resolving the branch env. Lets callers
	 * supply already-persisted values (e.g. the existing `.env` for `env pull`) so credential
	 * secrets — Neon Auth keys and the platform default (or minted fallback) `api_token` /
	 * `s3_secret_access_key` — are **reused** rather than re-revealed or re-minted on every
	 * run. See {@link fetchEnvReusingSecrets}, which verifies them against the branch before
	 * keeping them.
	 */
	env?: NodeJS.ProcessEnv;
	/** File pulls may have changed the saved Auth URL and JWKS independently. */
	requireAuthMatch?: boolean;
	/** A --file override leaves other envFiles targets using the old credential. */
	partialTargets?: boolean;
	realtimePoll?: RealtimePoll;
	/**
	 * Resolve env for exactly these services, ignoring any `neon.ts`. This is
	 * `env pull --service`: an explicit selection is the user overriding the policy, so the
	 * tiered resolution below is skipped and the selection is checked against the branch's
	 * live state instead.
	 */
	services?: readonly NeonService[];
	/**
	 * Resolve exactly these OS-level env vars. Like {@link DevEnvContext.services}, this is
	 * an explicit selection that ignores `neon.ts`; when both are present their output is
	 * the union of complete service bundles and these individual keys.
	 */
	envKeys?: readonly EnvPullKey[];
	/**
	 * Add the AI Gateway to the **no-`neon.ts`** resolution. `pullConfig` cannot detect the
	 * gateway — it has no branch-level enabled state, only branch-credential capability — so
	 * a caller that wants it in the "everything this branch has" set has to ask. `neon env
	 * pull` and `neon dev` do; the pull bundled into `link` / `checkout` / `apply` does not.
	 * Ignored when {@link DevEnvContext.services} is set, since that selection already says.
	 */
	implyAiGateway?: boolean;
	/**
	 * Limit implicitly selected credential-backed services (object storage, the
	 * AI Gateway) to these. Object storage the branch has but this omits is left out and
	 * reported as `withheld`. Listing `ai-gateway` implies it like
	 * {@link DevEnvContext.implyAiGateway}.
	 */
	secretServices?: readonly NeonService[];
	/** Extra services to check against the branch when a local policy omits them. */
	refreshServices?: "all" | readonly NeonService[];
	/**
	 * Members of {@link DevEnvContext.services} the branch may not have yet. Each is resolved
	 * when the branch has it and reported in `skipped` when it does not, instead of failing
	 * the selection.
	 */
	optionalServices?: readonly NeonService[];
	/** Env pull needs function slugs even when their runtime secrets are unset. */
	omitUnsetFunctionEnv?: boolean;
	/**
	 * Explicit neon.ts path. When set, this file is the policy instead of the
	 * project directory's neon.ts. `claim create --config`
	 * uses the same file for registration and the bundled env pull.
	 */
	config?: string;
	/**
	 * The neon.ts the caller already loaded with {@link loadNeonConfig}, or `null` for none.
	 * Used instead of loading it again.
	 */
	policy?: Config | null;
	/** Role for the Postgres URLs (`env pull --role-name`). Omit to let `fetchEnv` auto-pick. */
	roleName?: string;
	/**
	 * This request is talking to Claimable Neon. Skip credential minting.
	 * neon.ts is still the source of truth when it only declares Postgres, Auth,
	 * the Data API, and Realtime; a policy that names AI Gateway, Functions, or
	 * Object Storage fails because those cannot be used until the project is claimed.
	 * Without a neon.ts, resolve provisioned Postgres / Auth / Data API / Realtime.
	 */
	claimable?: boolean;
	/**
	 * When neon.ts declares resources the branch does not have yet, resolve the declared
	 * services the branch does have and report the rest in
	 * {@link ResolvedNeonEnvVars.undeployed}, instead of throwing {@link DevEnvMismatchError}.
	 * For `env pull` and the pull bundled into `link` / `checkout`, where writing nothing would
	 * leave the previously pinned branch's env in place. `dev` leaves it unset.
	 */
	skipUndeployed?: boolean;
};

/** The API-targeting options every runtime call forwards from the context. */
const apiOptions = (ctx: DevEnvContext) => ({
	...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
	...(ctx.apiHost ? { apiHost: ctx.apiHost } : {}),
	...(ctx.api ? { api: ctx.api } : {}),
});

/** Policy mismatches hard-stop because running without declared env vars violates user intent. */
export class DevEnvMismatchError extends Error {
	override readonly name = "DevEnvMismatchError";
}

/**
 * Signals that no project/branch context could be resolved, so there is nothing to
 * resolve env from. `resolveDevEnv` degrades on this (dev runs without injection);
 * `env pull` surfaces it (an explicit pull needs a branch).
 */
export class MissingBranchContextError extends Error {
	override readonly name = "MissingBranchContextError";
}

/**
 * Thrown when an explicit `--service` / `--env` selection needs a service the branch lacks.
 * Unlike the policy path — where the same situation is a {@link DevEnvMismatchError} pointing
 * at `deploy` — the user named the service on the command line, so the fix is to provision it
 * or drop it from the selection.
 */
export class ServiceNotOnBranchError extends Error {
	override readonly name = "ServiceNotOnBranchError";
}

/** What {@link resolveNeonEnvVars} produced, and what it could not. */
export type ResolvedNeonEnvVars = ReusedBranchEnv & {
	/** Keeps implicit resolution failures visible while explicit selections fail directly. */
	skipped?: readonly NeonService[];
	/** Services the branch has that {@link DevEnvContext.secretServices} left out. */
	withheld?: readonly NeonService[];
	/** Discovered storage is written only to targets without third-party AWS settings. */
	implicitStorage?: boolean;
	/** Plan identifiers neon.ts declares that the branch lacks; see {@link DevEnvContext.skipUndeployed}. */
	undeployed?: readonly string[];
	/**
	 * Set when the no-`neon.ts` resolution found no buckets on the branch. `failed` is the
	 * bucket list's error response when it was read as "no buckets".
	 */
	noBuckets?: { failed?: PulledBranchConfig["bucketsUnavailable"] };
};

const CLAIMABLE_UNSUPPORTED_SERVICES: ReadonlySet<NeonService> = new Set([
	"ai-gateway",
	"functions",
	"object-storage",
]);

const CLAIMABLE_RESOLVE_ORDER = [
	"postgres",
	"auth",
	"data-api",
	"realtime",
] as const;

const emptyClaimableCredential = (): CredentialOutcome => ({
	issued: false,
	keys: [],
	fresh: [],
	revoked: [],
	superseded: [],
});

const isClaimableUnsupportedService = (service: NeonService): boolean =>
	CLAIMABLE_UNSUPPORTED_SERVICES.has(service);

export const dropClaimableUnsupported = (
	services: readonly NeonService[],
	envKeys: readonly EnvPullKey[],
): {
	services: NeonService[];
	envKeys: EnvPullKey[];
	skipped: NeonService[];
} => {
	const skipped: NeonService[] = [];
	const keptServices: NeonService[] = [];
	for (const service of services) {
		if (isClaimableUnsupportedService(service)) {
			if (!skipped.includes(service)) skipped.push(service);
			continue;
		}
		keptServices.push(service);
	}
	const keptKeys: EnvPullKey[] = [];
	for (const key of envKeys) {
		const service = serviceForEnvKey(key);
		if (service !== null && isClaimableUnsupportedService(service)) {
			if (!skipped.includes(service)) skipped.push(service);
			continue;
		}
		keptKeys.push(key);
	}
	return { services: keptServices, envKeys: keptKeys, skipped };
};

const warnClaimableSkipped = (skipped: readonly NeonService[]): void => {
	if (skipped.length === 0) return;
	log.warning(
		"Skipped %s: not available on an unclaimed Claimable Neon project. " +
			"Postgres, Auth, the Data API, and Realtime can be pulled when they are provisioned.",
		skipped.join(", "),
	);
};

/**
 * Claimable Neon does not complete concurrent Management API reads.
 * Resolve one allowed service at a time.
 */
const resolveClaimableServicesSequentially = async (
	ctx: DevEnvContext,
	services: readonly NeonService[],
	envKeys: readonly EnvPullKey[],
): Promise<ResolvedNeonEnvVars> => {
	const leftover = envKeys.filter((key) => serviceForEnvKey(key) === null);
	const parts: ResolvedNeonEnvVars[] = [];
	for (const service of CLAIMABLE_RESOLVE_ORDER) {
		const named = services.includes(service);
		const keysForService = [
			...envKeys.filter((key) => serviceForEnvKey(key) === service),
			...(service === "postgres" ? leftover : []),
		];
		if (!named && keysForService.length === 0) continue;
		parts.push(
			await resolveSelectedServices(
				ctx,
				named ? [service] : [],
				keysForService,
			),
		);
	}
	const resolvedPostgresPartition =
		services.includes("postgres") ||
		envKeys.some((key) => serviceForEnvKey(key) === "postgres");
	if (leftover.length > 0 && !resolvedPostgresPartition) {
		parts.push(await resolveSelectedServices(ctx, [], leftover));
	}
	if (parts.length === 0) {
		return { vars: {}, credential: emptyClaimableCredential() };
	}
	const vars = Object.assign({}, ...parts.map((part) => part.vars));
	const skipped = parts.flatMap((part) => part.skipped ?? []);
	return {
		vars,
		credential: emptyClaimableCredential(),
		...(skipped.length > 0 ? { skipped } : {}),
	};
};

const resolveClaimableLiveEnv = async (
	ctx: DevEnvContext,
): Promise<ResolvedNeonEnvVars> => {
	const { projectId, branchId } = ctx;
	if (!projectId || !branchId) {
		throw new MissingBranchContextError(
			`No project/branch context found. Link a branch (\`${getCliName()} link\` / ` +
				`\`${getCliName()} checkout\`) or pass --project-id and --branch.`,
		);
	}
	const api = apiFor(ctx);
	const auth = await api.getNeonAuth(projectId, branchId);
	const dataApiEnabled = await readDataApiEnabled(api, projectId, branchId);
	const realtime = await absentWhenUnavailable(
		() => readRealtime(api, projectId, branchId),
		{ enabled: false, pending: false },
	);
	const services: NeonService[] = ["postgres"];
	if (auth !== null) services.push("auth");
	if (dataApiEnabled !== false) services.push("data-api");
	if (realtime.enabled || realtime.pending) services.push("realtime");
	return await resolveClaimableServicesSequentially(ctx, services, []);
};

const throwPolicyMissingOnBranch = (names: string, branchId: string): never => {
	throw new DevEnvMismatchError(
		`Your neon.ts declares ${names} for branch ${branchId}, but the branch ` +
			"does not have it yet, so the matching env vars cannot be injected. " +
			`Provision it first with \`${getCliName()} deploy\` (or \`${getCliName()} config apply\`), ` +
			`then re-run \`${getCliName()} dev\`.`,
	);
};

/**
 * Honor neon.ts on Claimable Neon without going through `plan` / `fetchEnv`.
 * Those fire concurrent Management API reads, which Claimable does not complete.
 */
const resolveClaimablePolicyEnv = async (
	ctx: DevEnvContext,
	config: Config,
): Promise<ResolvedNeonEnvVars> => {
	const declared = declaredNeonServices(config);
	const unsupported = declared.filter(isClaimableUnsupportedService);
	if (unsupported.length > 0) {
		throw new DevEnvMismatchError(
			`Your neon.ts declares ${unsupported.join(", ")}, which cannot be used ` +
				"on an unclaimed Claimable Neon project. Remove those services from neon.ts.",
		);
	}
	const { projectId, branchId } = ctx;
	if (!projectId || !branchId) {
		throw new MissingBranchContextError(
			"Found a neon.ts but could not resolve the project/branch. " +
				`Run \`${getCliName()} link\` and \`${getCliName()} checkout <branch>\`, or pass ` +
				"--project-id / --branch.",
		);
	}
	const api = apiFor(ctx);
	const missing: NeonService[] = [];
	if (declared.includes("auth")) {
		const auth = await api.getNeonAuth(projectId, branchId);
		if (auth === null) missing.push("auth");
	}
	if (declared.includes("data-api")) {
		const dataApiEnabled = await readDataApiEnabled(
			api,
			projectId,
			branchId,
		);
		if (dataApiEnabled === false) missing.push("data-api");
	}
	if (declared.includes("realtime")) {
		const realtime = await readRealtime(api, projectId, branchId);
		if (!realtime.enabled && !realtime.pending) missing.push("realtime");
	}
	if (missing.length > 0) {
		throwPolicyMissingOnBranch(missing.join(", "), branchId);
	}
	return await resolveClaimableServicesSequentially(
		ctx,
		["postgres", ...declared],
		[],
	);
};

const resolveClaimableNeonEnvVars = async (
	ctx: DevEnvContext,
): Promise<ResolvedNeonEnvVars> => {
	if (ctx.services !== undefined || ctx.envKeys !== undefined) {
		const dropped = dropClaimableUnsupported(
			ctx.services ?? [],
			ctx.envKeys ?? [],
		);
		warnClaimableSkipped(dropped.skipped);
		if (dropped.services.length === 0 && dropped.envKeys.length === 0) {
			return {
				vars: {},
				credential: emptyClaimableCredential(),
				...(dropped.skipped.length > 0
					? { skipped: dropped.skipped }
					: {}),
			};
		}
		const resolved = await resolveClaimableServicesSequentially(
			ctx,
			dropped.services,
			dropped.envKeys,
		);
		const skipped = [...(resolved.skipped ?? []), ...dropped.skipped];
		return {
			...resolved,
			...(skipped.length > 0 ? { skipped } : {}),
		};
	}
	const config = await policyFor(ctx);
	if (config) {
		return await resolveClaimablePolicyEnv(ctx, config);
	}
	return await resolveClaimableLiveEnv(ctx);
};

/**
 * Resolve the branch's Neon env vars (pooled / direct `DATABASE_URL`, plus Auth /
 * Data API / Realtime when enabled) into a `{ KEY: value }` map. Shared by `neon dev` (which
 * injects them) and `neon env pull` (which writes them to a `.env` file).
 *
 * Tiered:
 *
 *   0. {@link DevEnvContext.services} or {@link DevEnvContext.envKeys} is set -> that
 *      selection *is* the policy, and any `neon.ts` is ignored. See
 *      {@link resolveSelectedServices}.
 *   1. a `neon.ts` policy is found -> file pulls also check {@link DevEnvContext.refreshServices}
 *      on the branch, reporting missing declarations from the same reads. Otherwise we first
 *      check it against the branch's live state (`plan`); if it declares a resource
 *      the branch is missing, we stop with a {@link DevEnvMismatchError} pointing at
 *      `neonctl deploy`, or with {@link DevEnvContext.skipUndeployed} resolve the rest.
 *      Function and trigger declarations are excluded from that check: local env does
 *      not depend on whether either is deployed. Otherwise `fetchEnv` evaluates the
 *      policy.
 *   2. no `neon.ts`, but a project + branch are known -> `pullConfig` reads the
 *      branch's live state (Auth / Data API / Realtime enablement plus any object-storage
 *      buckets) into a config, then `fetchEnv` resolves what is actually enabled —
 *      so a branch with a bucket gets its `AWS_*` storage vars pulled with no policy. With
 *      {@link DevEnvContext.implyAiGateway}, the AI Gateway is added on top, since
 *      `pullConfig` cannot read it back. {@link DevEnvContext.secretServices} narrows the
 *      credential-backed services.
 *   3. otherwise -> throw {@link MissingBranchContextError}.
 *
 * {@link DevEnvContext.claimable} keeps the same precedence. Credentials are not
 * minted. A neon.ts that names AI Gateway, Functions, or Object Storage fails
 * instead of pulling a subset. The live and policy reads run one service at a
 * time because Claimable Neon does not complete concurrent Management API reads.
 *
 * Unlike {@link resolveDevEnv}, this never swallows errors — callers decide how to
 * handle them.
 */
export const resolveNeonEnvVars = async (
	input: DevEnvContext,
): Promise<ResolvedNeonEnvVars> => {
	const poll = realtimePoll(
		Number(process.env.NEON_REALTIME_POLL_TIMEOUT_MS) || undefined,
		Number(process.env.NEON_REALTIME_POLL_INTERVAL_MS) || undefined,
	);
	const ctx =
		input.projectId && input.branchId && (input.api || input.apiKey)
			? {
					...input,
					api: envPullApi(apiFor(input), poll),
					realtimePoll: poll,
				}
			: input;
	if (ctx.claimable) {
		return await resolveClaimableNeonEnvVars(ctx);
	}
	if (ctx.services !== undefined || ctx.envKeys !== undefined) {
		return await resolveSelectedServices(
			ctx,
			ctx.services ?? [],
			ctx.envKeys ?? [],
		);
	}

	const config = await policyFor(ctx);

	if (config) {
		if (!ctx.projectId || !ctx.branchId) {
			throw new MissingBranchContextError(
				"Found a neon.ts but could not resolve the project/branch. " +
					`Run \`${getCliName()} link\` and \`${getCliName()} checkout <branch>\`, or pass ` +
					"--project-id / --branch.",
			);
		}
		const declared = declaredNeonServices(config);
		// An explicit false is a policy decision, not an omitted service.
		const refresh =
			ctx.refreshServices === "all"
				? ENV_PULL_SERVICES
				: (ctx.refreshServices ?? []);
		const extra = refresh.filter((service) => {
			switch (service) {
				case "auth":
					return config.auth === undefined;
				case "data-api":
					return config.dataApi === undefined;
				case "realtime":
					return config.preview?.realtime === undefined;
				case "ai-gateway":
					return (
						authoredAiGateway(config) === undefined &&
						ctx.secretServices?.includes("ai-gateway") === true
					);
				case "object-storage":
					return !declared.includes(service);
				default:
					return false;
			}
		});
		// Storage credentials cover the branch even if none of its buckets match the policy.
		if (extra.length > 0 || refresh.includes("object-storage")) {
			return await resolvePolicyWithExtras(ctx, config, declared, extra);
		}
		const undeployed = await undeployedResources(
			withoutFunctionsAndTriggers(config),
			ctx,
		);
		if (undeployed.length === 0) return await fetchAndProject(config, ctx);
		if (!ctx.skipUndeployed) {
			throwPolicyMissingOnBranch(undeployed.join(", "), ctx.branchId);
		}
		// Functions are always selected because the full policy pull always writes the
		// function host suffix, and the caller prunes what this resolve does not return.
		const resolved = await resolveSelectedServices(
			ctx,
			[
				"postgres",
				"functions",
				...deployedDeclaredServices(config, undeployed),
			],
			[],
		);
		return { ...resolved, undeployed };
	}

	if (ctx.projectId && ctx.branchId) {
		const pulled = await pullConfig({
			projectId: ctx.projectId,
			branchId: ctx.branchId,
			...apiOptions(ctx),
		});
		// The read-back config's branch closure ignores its argument, so the snapshot does
		// not need the parent id that `pullConfig` reports only as a name.
		const resolvedBranch: NeonBranchSnapshot = {
			id: pulled.branch.id,
			name: pulled.branch.name,
			isDefault: pulled.branch.isDefault,
			protected: pulled.branch.protected,
			...(pulled.branch.expiresAt
				? { expiresAt: pulled.branch.expiresAt }
				: {}),
		};
		// Without a policy a plain pull already owns the full storage bundle,
		// including nonempty placeholders copied from .env.example.
		const keep =
			ctx.refreshServices === "all" ? undefined : ctx.secretServices;
		const { config, withheld } = withholdSecretServices(
			pulled.config,
			keep,
		);
		// The AI Gateway is resolved separately because it has no read-back state.
		const resolved =
			ctx.implyAiGateway ||
			(ctx.secretServices?.includes("ai-gateway") ?? false)
				? await resolveWithImpliedGateway(config, ctx, {
						projectId: ctx.projectId,
						branchId: ctx.branchId,
						resolvedBranch,
						// Storage keys this pull leaves unrefreshed may name the credential a
						// refreshed gateway token replaces.
						revokeSuperseded:
							keep === undefined ||
							config.preview?.buckets !== undefined,
					})
				: await fetchAndProject(config, ctx, {
						resolvedBranch,
					});
		return {
			...resolved,
			...(withheld.length > 0 ? { withheld } : {}),
			...(pulled.config.preview?.buckets === undefined
				? {
						noBuckets: pulled.bucketsUnavailable
							? { failed: pulled.bucketsUnavailable }
							: {},
					}
				: {}),
		};
	}

	throw new MissingBranchContextError(
		`No project/branch context found. Link a branch (\`${getCliName()} link\` / ` +
			`\`${getCliName()} checkout\`) or pass --project-id and --branch.`,
	);
};

/** Drop the read-back object storage when `keep` does not name it. */
const withholdSecretServices = (
	config: Config,
	keep: readonly NeonService[] | undefined,
): { config: Config; withheld: NeonService[] } => {
	if (
		keep === undefined ||
		keep.includes("object-storage") ||
		config.preview?.buckets === undefined
	) {
		return { config, withheld: [] };
	}
	const { buckets: _, ...preview } = config.preview;
	return { config: { ...config, preview }, withheld: ["object-storage"] };
};

/** The same config with the AI Gateway enabled, leaving any other `preview` entries intact. */
const withAiGateway = (config: Config): Config => ({
	...config,
	preview: { ...config.preview, aiGateway: true },
});

/**
 * Tier-2 resolution with the AI Gateway added on top of the branch's read-back state.
 *
 * The gateway is not detectable — `pullConfig` reports no enabled flag for it — so it is
 * implied rather than observed. Nobody named it, so it must never be the reason the whole
 * resolve fails: a project outside the regions where branch credentials exist would otherwise
 * lose its `DATABASE_URL` too, and `neon dev` would start with no env at all.
 *
 * So the gateway is only added once its credential endpoint has been shown to answer, by
 * reading the branch's credentials first. A project that does not have them says so on a
 * read, before anything is revealed or minted — which is the whole question, since the
 * gateway's env is a credential and nothing else.
 *
 * Deciding this **before** resolving, rather than by catching and retrying, is what keeps it
 * honest. A retry re-runs every call the first attempt made, so it would blame the gateway for
 * a one-off failure in shared work, and — worse — a first attempt that revealed or minted a
 * credential and then failed would be papered over by a second that succeeds without one,
 * swallowing the error and stranding a secret nobody holds. Once the read succeeds, a later
 * failure is a real failure and propagates: the same thing already happens on a branch with
 * object storage, whose credential is revealed (or minted as a fallback) whether or not the
 * gateway is involved.
 */
const resolveWithImpliedGateway = async (
	config: Config,
	ctx: DevEnvContext,
	/** Resolved by the caller, which is the branch this env belongs to. */
	branch: {
		projectId: string;
		branchId: string;
		resolvedBranch?: NeonBranchSnapshot;
		revokeSuperseded?: boolean;
	},
): Promise<ResolvedNeonEnvVars> => {
	const unreachable = await credentialsUnreachable(ctx, branch);
	if (unreachable === null) {
		return await fetchAndProject(withAiGateway(config), ctx, branch);
	}
	// Deliberately does not assert that the project lacks the gateway: a read can also fail
	// for a reason that has nothing to do with the feature, and this is not the place to
	// guess which. Name both, and the command that answers it.
	log.warning(
		"Could not reach the AI Gateway's credentials, so %s were not resolved. Everything " +
			"else was. Either this project does not have the AI Gateway, or the call failed — " +
			`\`${getCliName()} env pull -s ai-gateway\` will say which.\nDetails: %s`,
		[
			NEON_ENV_VAR_KEYS.aiGateway.apiKey,
			NEON_ENV_VAR_KEYS.aiGateway.baseUrl,
		].join(" and "),
		unreachable,
	);
	// The file can still use the same credential for the unreachable gateway.
	const pulled = await fetchAndProject(config, ctx, {
		...branch,
		revokeSuperseded: false,
	});
	return {
		...pulled,
		skipped: [...(pulled.skipped ?? []), "ai-gateway"],
	};
};

/**
 * Why the branch's credentials could not be read, or `null` when they could. A plain read: it
 * mints nothing, revokes nothing, and changes nothing, so asking is free of the side effects
 * that make a failed resolve ambiguous.
 */
const credentialsUnreachable = async (
	ctx: DevEnvContext,
	branch: { projectId: string; branchId: string },
): Promise<string | null> => {
	try {
		await apiFor(ctx).listCredentials(branch.projectId, branch.branchId);
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
};

/** The adapter for direct branch reads: the injected one in tests, else built from options. */
const apiFor = (ctx: DevEnvContext): NeonApi =>
	ctx.api ??
	createNeonApiFromOptions("neon env", {
		...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
		...(ctx.apiHost ? { apiHost: ctx.apiHost } : {}),
	});

function shareRead<Args extends string[], T>(
	read: (...args: Args) => Promise<T>,
) {
	let saved: { args: Args; result: Promise<T> } | undefined;
	return (...args: Args) => {
		if (!saved || args.some((arg, index) => arg !== saved?.args[index])) {
			saved = { args, result: read(...args) };
		}
		return saved.result;
	};
}

/** Discovery, policy checks and env resolution share reads for this pull only. */
function envPullApi(api: NeonApi, poll: RealtimePoll): NeonApi {
	const reads: Partial<NeonApi> = {
		listBranchDatabases: shareRead((...args) =>
			api.listBranchDatabases(...args),
		),
		getNeonAuth: shareRead((...args) => api.getNeonAuth(...args)),
		getNeonDataApi: shareRead((...args) => api.getNeonDataApi(...args)),
		listCredentials: shareRead((...args) => api.listCredentials(...args)),
	};
	const state = api.getProjectBranchRealtime?.bind(api);
	const secret = api.getProjectBranchRealtimeSecret?.bind(api);
	if (state) {
		let readState = shareRead((project: string, branch: string) =>
			settledRealtime(() => state(project, branch), poll),
		);
		reads.getProjectBranchRealtime = (...args) => readState(...args);
		if (secret) {
			reads.getProjectBranchRealtimeSecret = async (project, branch) => {
				const value = await secret(project, branch);
				// A rotation started after discovery. Poll the live state again.
				if (value.pending) readState = state;
				return value;
			};
		}
	}
	return new Proxy(api, {
		get(target, key) {
			const read = Reflect.get(reads, key);
			if (read) return read;
			const method = Reflect.get(target, key);
			return typeof method === "function" ? method.bind(target) : method;
		},
	});
}

/**
 * Tier-0: resolve exactly what `--service` / `--env` selected, with `neon.ts` ignored.
 *
 * The selection is checked against live project and branch state so a service that is named
 * but not provisioned fails by name, instead of quietly contributing dead vars. `postgres`
 * needs no check because every branch has it.
 */
const resolveSelectedServices = async (
	ctx: DevEnvContext,
	directServices: readonly NeonService[],
	envKeys: readonly EnvPullKey[],
): Promise<ResolvedNeonEnvVars> => {
	const { config, skipped, selectedKeys } = await readServiceConfig(
		ctx,
		directServices,
		envKeys,
	);
	// A persisted credential may also back an unselected service.
	const resolved = await fetchAndProject(config, ctx, {
		keys: selectedKeys,
		revokeSuperseded: false,
	});
	return skipped.length > 0 ? { ...resolved, skipped } : resolved;
};

/** A policy can manage just one part of a branch. Check the other services before pruning their keys. */
const resolvePolicyWithExtras = async (
	ctx: DevEnvContext,
	policy: Config,
	declared: readonly NeonService[],
	extra: readonly NeonService[],
): Promise<ResolvedNeonEnvVars> => {
	const services = [
		...declared,
		...extra.filter((service) => service !== "ai-gateway"),
	];
	const { config, skipped, projectId, branchId, bucketsUnavailable } =
		await readServiceConfig(
			{ ...ctx, optionalServices: extra },
			services,
			[],
			declared,
		);
	const undeployed: string[] = skipped
		.filter(
			(service) =>
				declared.includes(service) && service !== "object-storage",
		)
		.map((service) => (service === "data-api" ? "dataApi" : service));
	const buckets = Object.keys(authoredBuckets(config) ?? {});
	const declaredBuckets = Object.keys(authoredBuckets(policy) ?? {});
	for (const name of declaredBuckets) {
		if (!buckets.includes(name)) undeployed.push(`bucket:${name}`);
	}
	const deployedBucket = declaredBuckets.some((name) =>
		buckets.includes(name),
	);
	const withholdStorage =
		!deployedBucket &&
		buckets.length > 0 &&
		ctx.secretServices?.includes("object-storage") === false;
	if (
		withholdStorage ||
		(!deployedBucket &&
			ctx.refreshServices !== "all" &&
			!ctx.refreshServices?.includes("object-storage"))
	) {
		delete config.buckets;
	}
	if (policy.branch) config.branch = policy.branch;
	// Declared functions add invocation scope when a fallback credential is needed.
	const functions = authoredFunctions(policy);
	if (functions) config.functions = functions;
	const resolved = extra.includes("ai-gateway")
		? await resolveWithImpliedGateway(config, ctx, {
				projectId,
				branchId,
			})
		: await fetchAndProject(config, ctx);
	return {
		...resolved,
		...(!deployedBucket && config.buckets ? { implicitStorage: true } : {}),
		...(undeployed.length ? { undeployed } : {}),
		...(withholdStorage ? { withheld: ["object-storage"] } : {}),
		...(extra.includes("object-storage") && buckets.length === 0
			? {
					noBuckets: bucketsUnavailable
						? { failed: bucketsUnavailable }
						: {},
				}
			: {}),
	};
};

const readServiceConfig = async (
	ctx: DevEnvContext,
	directServices: readonly NeonService[],
	envKeys: readonly EnvPullKey[],
	declared: readonly NeonService[] = [],
) => {
	const { projectId, branchId } = ctx;
	if (!projectId || !branchId) {
		throw new MissingBranchContextError(
			"An explicit env selection needs a project and branch to read from. " +
				`Run \`${getCliName()} link\` and \`${getCliName()} checkout <branch>\`, or pass ` +
				"--project-id / --branch.",
		);
	}
	const impliedServices = servicesForEnvKeys(envKeys);
	const services = ENV_PULL_SERVICES.filter(
		(service) =>
			directServices.includes(service) ||
			impliedServices.includes(service),
	);
	const selectedKeys = envKeysForSelection(directServices, envKeys);

	// Read only the services that were named, rather than going through `pullConfig`. That
	// keeps a selection independent of everything else on the branch — `pullConfig` also
	// enumerates functions and credentials, so a failure there would abort `-s auth` — and it
	// keeps an "object storage isn't available for this project" error intact, which
	// `pullConfig` degrades to an empty bucket list and would report as "no buckets".
	const api = apiFor(ctx);
	const has = (service: (typeof ENV_PULL_SERVICES)[number]): boolean =>
		services.includes(service);
	const optional = ctx.optionalServices ?? [];
	let bucketsUnavailable: PulledBranchConfig["bucketsUnavailable"];
	const read = <T>(
		service: NeonService,
		load: () => Promise<T>,
		absent: T,
		onUnavailable?: (error: PlatformError) => void,
	): Promise<T> =>
		optional.includes(service)
			? absentWhenUnavailable(load, absent, onUnavailable)
			: load();
	const checkAiGateway =
		has("ai-gateway") &&
		!selectedKeys.includes(NEON_ENV_VAR_KEYS.aiGateway.apiKey);
	const [auth, dataApiEnabled, realtime, buckets, aiGatewayAvailable] =
		await Promise.all([
			has("auth")
				? read("auth", () => api.getNeonAuth(projectId, branchId), null)
				: null,
			has("data-api")
				? read(
						"data-api",
						() => readDataApiEnabled(api, projectId, branchId),
						false,
					)
				: null,
			has("realtime")
				? read(
						"realtime",
						() => readRealtime(api, projectId, branchId),
						{ enabled: false, pending: false },
					)
				: null,
			has("object-storage")
				? read(
						"object-storage",
						() => api.listBranchBuckets(projectId, branchId),
						[],
						({ details: { status, neonMessage, requestId } }) => {
							bucketsUnavailable = {
								...(typeof status === "number"
									? { status }
									: {}),
								...(typeof neonMessage === "string"
									? { neonMessage }
									: {}),
								...(typeof requestId === "string"
									? { requestId }
									: {}),
							};
						},
					)
				: null,
			checkAiGateway
				? readAiGatewayAvailable(api, projectId, branchId)
				: null,
		]);

	const { config, skipped } = configForServices(
		services,
		branchId,
		{
			authEnabled: auth !== null,
			dataApiEnabled,
			realtimeEnabled: realtime?.enabled ?? false,
			buckets: buckets ?? [],
			// A token selection validates availability while minting. The read-only check is
			// needed only when the base URL was selected on its own.
			aiGatewayAvailable: aiGatewayAvailable ?? true,
		},
		// Missing declarations get a deploy hint. Failed reads of declared services
		// propagate because we cannot tell whether they need deploying.
		{ directServices, envKeys, optional: [...optional, ...declared] },
	);
	return {
		config,
		skipped,
		selectedKeys,
		projectId,
		branchId,
		bucketsUnavailable,
	};
};

/**
 * Read an optional service's live state, treating a feature the project or region lacks
 * (`FeatureUnavailable`, or a route-level 404) as absent, as `pullConfig` does.
 */
const absentWhenUnavailable = async <T>(
	load: () => Promise<T>,
	absent: T,
	onUnavailable?: (error: PlatformError) => void,
): Promise<T> => {
	try {
		return await load();
	} catch (error) {
		if (
			isPlatformError(error) &&
			(error.code === ErrorCode.FeatureUnavailable ||
				(error.code === ErrorCode.NotFound &&
					error.details.status === 404))
		) {
			onUnavailable?.(error);
			return absent;
		}
		throw error;
	}
};

/**
 * Whether the branch has a Data API integration — or `null` when that cannot be determined.
 *
 * It is enabled per branch *and database*, so this has to probe the database `fetchEnv` will
 * resolve the URL from, or the two would disagree. That is Neon's default `neondb`, else the
 * only database; several databases with no `neondb` is a case `fetchEnv` refuses to auto-pick
 * at all. Reporting "no Data API integration" there would be a claim this read cannot support,
 * so it answers `null` and lets `fetchEnv` raise its own ambiguity error, which names the
 * databases and the fix.
 */
const readDataApiEnabled = async (
	api: NeonApi,
	projectId: string,
	branchId: string,
): Promise<boolean | null> => {
	const databases = await api.listBranchDatabases(projectId, branchId);
	const database =
		databases.find((db) => db.name === NEON_DEFAULT_DATABASE) ??
		(databases.length === 1 ? databases[0] : undefined);
	if (!database) return databases.length === 0 ? false : null;
	const dataApi: NeonDataApiSnapshot | null = await api.getNeonDataApi(
		projectId,
		branchId,
		database.name,
	);
	return dataApi !== null;
};

const readAiGatewayAvailable = async (
	api: NeonApi,
	projectId: string,
	branchId: string,
): Promise<boolean> => {
	try {
		await api.listCredentials(projectId, branchId);
		return true;
	} catch (error) {
		if (
			isPlatformError(error) &&
			error.code === ErrorCode.FeatureUnavailable &&
			(error.details.status === 404 || error.details.status === 501)
		) {
			return false;
		}
		throw error;
	}
};

const readRealtime = async (
	api: NeonApi,
	projectId: string,
	branchId: string,
): Promise<NeonRealtimeSnapshot> => {
	const getRealtime = api.getProjectBranchRealtime;
	if (!getRealtime) {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"This NeonApi adapter does not implement getProjectBranchRealtime.",
		);
	}
	return await getRealtime.call(api, projectId, branchId);
};

/** Neon's default database, and the one `fetchEnv` prefers when a branch has several. */
const NEON_DEFAULT_DATABASE = "neondb";

/**
 * Build the `Config` an explicit `--service` / `--env` selection stands for, raising
 * {@link ServiceNotOnBranchError} for anything the branch does not have. Naming a service
 * that isn't there has to fail rather than contribute no vars, or a scoped pull would report
 * "no Neon env variables to pull" — which reads as a statement about the branch rather than
 * about the selection. An optional service the branch lacks is returned in `skipped` instead.
 */
const configForServices = (
	services: readonly NeonService[],
	branchId: string,
	branch: {
		authEnabled: boolean;
		/** `null` when the read could not decide — see {@link readDataApiEnabled}. */
		dataApiEnabled: boolean | null;
		realtimeEnabled: boolean;
		buckets: NeonBucketSnapshot[];
		aiGatewayAvailable: boolean;
	},
	selection: {
		directServices: readonly NeonService[];
		envKeys: readonly EnvPullKey[];
		optional: readonly NeonService[];
	},
): { config: Config; skipped: NeonService[] } => {
	// The command that provisions each one, for a user who may well have no `neon.ts` — in
	// which case `deploy` / `config apply` would be no help at all.
	const provisionWith: Record<string, string> = {
		auth: `${getCliName()} neon-auth enable`,
		"data-api": `${getCliName()} data-api create`,
		realtime: `${getCliName()} realtime enable`,
		"object-storage": `${getCliName()} buckets create <name>`,
	};
	const notOnBranch = (service: NeonService, what: string): never => {
		if (!selection.directServices.includes(service)) {
			const keys = selection.envKeys.filter(
				(key) => serviceForEnvKey(key) === service,
			);
			const names = keys.join(", ");
			throw new ServiceNotOnBranchError(
				`--env ${names}: branch ${branchId} has no ${what}, so ${names} cannot be pulled. ` +
					`Provision it first (\`${provisionWith[service]}\`, or in the Neon Console), ` +
					`or drop ${names} from --env.`,
			);
		}
		throw new ServiceNotOnBranchError(
			`--service ${service}: branch ${branchId} has no ${what}, so there are no ` +
				`${service} env vars to pull. Provision it first (\`${provisionWith[service]}\`, ` +
				`or in the Neon Console), or drop ${service} from --service.`,
		);
	};
	const aiGatewayUnavailable = (): never => {
		const reason =
			"AI Gateway is not available for this Neon project because branch credentials are unavailable";
		if (selection.directServices.includes("ai-gateway")) {
			throw new ServiceNotOnBranchError(
				`--service ai-gateway: ${reason}. Use another project, or drop ai-gateway from --service.`,
			);
		}
		const names = selection.envKeys
			.filter((key) => serviceForEnvKey(key) === "ai-gateway")
			.join(", ");
		throw new ServiceNotOnBranchError(
			`--env ${names}: ${reason}, so ${names} cannot be pulled. ` +
				`Use another project, or drop ${names} from --env.`,
		);
	};

	const skipped: NeonService[] = [];
	const onBranch = (
		service: NeonService,
		present: boolean,
		what: string,
	): boolean => {
		if (present) return true;
		if (!selection.optional.includes(service)) notOnBranch(service, what);
		skipped.push(service);
		return false;
	};

	const config: Config = {};
	if (
		services.includes("auth") &&
		onBranch("auth", branch.authEnabled, "Neon Auth integration")
	) {
		config.auth = true;
	}
	// Only a positive "not there" counts as not on the branch; an undecidable read defers to `fetchEnv`.
	if (
		services.includes("data-api") &&
		onBranch(
			"data-api",
			branch.dataApiEnabled !== false,
			"Data API integration",
		)
	) {
		config.dataApi = true;
	}
	if (
		services.includes("realtime") &&
		onBranch("realtime", branch.realtimeEnabled, "Realtime integration")
	) {
		config.preview = { realtime: true };
	}
	if (
		services.includes("object-storage") &&
		onBranch(
			"object-storage",
			branch.buckets.length > 0,
			"object-storage buckets",
		)
	) {
		config.buckets = Object.fromEntries(
			branch.buckets.map((bucket) => [
				bucket.name,
				{ access: bucket.accessLevel },
			]),
		);
	}
	if (services.includes("ai-gateway")) {
		if (!branch.aiGatewayAvailable) aiGatewayUnavailable();
		config.aiGateway = true;
	}

	return { config, skipped };
};

/**
 * The outcome of {@link resolveDevEnv}: the resolved Neon branch vars plus, when none could
 * be injected, a calm and actionable `skipped` reason for the dev server to surface. We
 * return the reason rather than logging it here so the imperative shell (`neon dev`) can
 * present it in context (in the banner, next to the URLs) — keeping this resolver a pure
 * "compute what env we have" function.
 */
export type DevEnvResolution = {
	/** Neon branch env vars to inject (DATABASE_URL[_UNPOOLED], NEON_AUTH_BASE_URL, …). */
	vars: Record<string, string>;
	/** What happened to the branch credential, when one was involved. */
	credential?: CredentialOutcome;
	/**
	 * Present only when `vars` is empty *because* resolution was skipped/degraded (not when
	 * the branch legitimately has no extra services). A short, actionable explanation.
	 */
	skipped?: { reason: string };
};

/**
 * `neon dev`'s env resolver: {@link resolveNeonEnvVars} with graceful degradation.
 *
 * - Success → `{ vars }` (possibly just the always-present Postgres URLs).
 * - No linked branch / project → `{ vars: {}, skipped }` with a "link a branch" hint; the
 *   function still runs locally, just without Neon env.
 * - Any other failure (offline, transient API error) → `{ vars: {}, skipped }` naming the
 *   cause; again non-fatal.
 * - {@link DevEnvMismatchError} (policy declares a secret-bearing service the branch lacks)
 *   is the one hard stop and is re-thrown for the caller to surface.
 */
export const resolveDevEnv = async (
	ctx: DevEnvContext,
): Promise<DevEnvResolution> => {
	try {
		const { vars, credential } = await resolveNeonEnvVars(ctx);
		return { vars, credential };
	} catch (err) {
		if (
			err instanceof DevEnvMismatchError ||
			err instanceof StagingOnlyError
		)
			throw err;
		if (err instanceof MissingBranchContextError) {
			log.debug("dev: %s; skipping env injection", err.message);
			return {
				vars: {},
				skipped: {
					reason:
						`no linked Neon branch — run \`${getCliName()} link\`, then ` +
						`\`${getCliName()} checkout <branch>\`, to inject DATABASE_URL and friends`,
				},
			};
		}
		const detail = err instanceof Error ? err.message : String(err);
		log.debug("dev: env resolution failed: %s", detail);
		return {
			vars: {},
			skipped: {
				reason: `could not reach Neon (${detail}); running without Neon env`,
			},
		};
	}
};

/**
 * Functions and triggers are omitted because `plan` treats undeployed ones as resources to
 * create, and local env does not depend on whether either is deployed.
 */
const withoutFunctionsAndTriggers = (config: Config): Config => {
	const next: Config = { ...config };
	if (next.functions !== undefined) delete next.functions;
	if (next.triggers !== undefined) delete next.triggers;
	if (next.preview?.functions) {
		const previewWithoutFunctions = { ...next.preview };
		delete previewWithoutFunctions.functions;
		next.preview = previewWithoutFunctions;
	}
	return next;
};

/**
 * Tier-1 guard. Dry-run the policy against the branch's live state and return
 * the plan identifiers of the branch-level resources it declares that the branch
 * is missing. Built on `plan` so it covers every present and future provisionable
 * resource for free: any `create` action is a resource `neonctl deploy` would
 * provision.
 */
const undeployedResources = async (
	config: Config,
	ctx: DevEnvContext,
): Promise<string[]> => {
	const result = await plan(config, {
		projectId: ctx.projectId as string,
		branchId: ctx.branchId as string,
		...apiOptions(ctx),
	});
	return result.applied
		.filter(isMissingResource)
		.map((change) => change.identifier);
};

/**
 * The services neon.ts declares minus those {@link undeployedResources} reported. Object
 * storage stays while any declared bucket exists, because the branch's storage credential
 * works for every bucket on it.
 */
const deployedDeclaredServices = (
	config: Config,
	undeployed: readonly string[],
): NeonService[] => {
	const declaredBuckets = Object.keys(authoredBuckets(config) ?? {});
	const undeployedBuckets = undeployed.filter((id) =>
		id.startsWith("bucket:"),
	);
	return declaredNeonServices(config).filter((service) => {
		switch (service) {
			case "auth":
				return !undeployed.includes("auth");
			case "data-api":
				return !undeployed.includes("dataApi");
			case "realtime":
				return !undeployed.includes("realtime");
			case "object-storage":
				return undeployedBuckets.length < declaredBuckets.length;
			default:
				return true;
		}
	});
};

/**
 * A planned change that provisions a branch-level resource the branch lacks: a
 * `create` on a service (Neon Auth, Data API, Realtime, a bucket). Branch setting
 * drift (`update`) and `noop`s are ignored — they don't block local dev — and
 * functions are excluded (see {@link withoutFunctionsAndTriggers}).
 */
const isMissingResource = (change: AppliedChange): boolean =>
	change.kind === "service" &&
	change.action === "create" &&
	!change.identifier.startsWith("function:");

const fetchAndProject = async (
	config: Config,
	ctx: DevEnvContext,
	opts: {
		keys?: readonly string[];
		revokeSuperseded?: boolean;
		resolvedBranch?: NeonBranchSnapshot;
	} = {},
): Promise<ResolvedNeonEnvVars> => {
	const result = await fetchEnvReusingSecrets(config, {
		projectId: ctx.projectId as string,
		branch: ctx.branchId as string,
		...apiOptions(ctx),
		...(ctx.env ? { env: ctx.env } : {}),
		...(ctx.requireAuthMatch ? { requireAuthMatch: true } : {}),
		...(ctx.realtimePoll ? { realtimePoll: ctx.realtimePoll } : {}),
		...(ctx.roleName ? { roleName: ctx.roleName } : {}),
		...(opts.keys ? { keys: opts.keys } : {}),
		...(ctx.partialTargets || opts.revokeSuperseded === false
			? { revokeSuperseded: false }
			: {}),
		...(opts.resolvedBranch ? { resolvedBranch: opts.resolvedBranch } : {}),
		// Deployed functions get NEON_FUNCTION_HOST_SUFFIX whether or not neon.ts declares
		// any, so local env carries it too.
		functionHostSuffix: "always",
	});
	return { vars: result.vars, credential: result.credential };
};

/**
 * Substrings that mark a module-resolution failure while loading `neon.ts` —
 * almost always because the project's dependencies aren't installed yet (the
 * config imports `@neon/config` & friends). Deliberately specific:
 * the generic "…or a missing dependency…" hint the loader always appends is
 * NOT in here, so a real syntax/runtime error doesn't get mislabeled.
 */
const MISSING_DEPENDENCY_HINTS = [
	"cannot find module",
	"cannot find package",
	"err_module_not_found",
	"failed to resolve",
	"could not resolve",
	"module not found",
];

/** Flatten an error and its `cause` chain to one lowercased string for matching. */
const errorChainText = (err: unknown): string => {
	const parts: string[] = [];
	let current: unknown = err;
	for (let depth = 0; current instanceof Error && depth < 6; depth++) {
		parts.push(current.message);
		current = (current as { cause?: unknown }).cause;
	}
	return parts.join("\n").toLowerCase();
};

const looksLikeMissingDependency = (err: unknown): boolean => {
	const text = errorChainText(err);
	return MISSING_DEPENDENCY_HINTS.some((hint) => text.includes(hint));
};

/**
 * Load the project's `neon.ts` policy (or `ctx.config`). Returns `null` when there is
 * none (the common "no config" case), and surfaces real load errors (e.g. a syntax error
 * in an existing file).
 */
export const loadNeonConfig = async (
	ctx: Pick<
		DevEnvContext,
		"cwd" | "contextFile" | "config" | "omitUnsetFunctionEnv"
	>,
): Promise<LoadedConfig | null> => {
	try {
		return await loadProjectConfig({
			cwd: ctx.cwd,
			...(ctx.contextFile ? { contextFile: ctx.contextFile } : {}),
			...(ctx.config ? { path: ctx.config } : {}),
			...(ctx.omitUnsetFunctionEnv
				? { unsetFunctionEnv: "omit" as const }
				: {}),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/Could not find a Neon config file/i.test(message)) {
			return null;
		}
		// A neon.ts that imports a package which isn't installed fails here with a
		// cryptic "Cannot find module …". Turn that into the actionable thing to do.
		if (looksLikeMissingDependency(err)) {
			throw new Error(
				"Could not load neon.ts: a package it imports is not installed. " +
					`Run \`${formatInstallCommand(resolvePackageManager(ctx.cwd))}\`, then try again.\n` +
					`Original error: ${message}`,
			);
		}
		throw err;
	}
};

const policyFor = async (ctx: DevEnvContext): Promise<Config | null> =>
	ctx.policy !== undefined
		? ctx.policy
		: ((await loadNeonConfig(ctx))?.config ?? null);
