import {
	type AuthUpdate,
	authUpdates,
	type NeonAuthSettingsSnapshot,
} from "./auth-settings.js";
import type {
	ConfigureRealtimeInput,
	EnableDataApiInput,
	NeonBranchSnapshot,
	NeonBucketSnapshot,
	NeonCustomDomainSnapshot,
	NeonEndpointSnapshot,
	NeonExtensionSnapshot,
	NeonFunctionSnapshot,
	NeonRealtimeSnapshot,
	NeonTriggerSnapshot,
} from "./neon-api.js";
import type {
	BucketAccessLevel,
	ComputeSettings,
	ConflictReport,
	DataApiSettings,
	ResolvedBranchConfig,
	ResolvedDataApiConfig,
	ResolvedFunctionConfig,
	ResolvedFunctionTrigger,
} from "./types.js";

/** The extensions `search: true` installs, in install order. */
export const LAKEBASE_SEARCH_EXTENSIONS = [
	"lakebase_vector",
	"lakebase_text",
] as const;

/**
 * A planned action to perform a single mutation against the Neon API. The diff engine
 * produces a list of these for `pushConfig` to execute (or report).
 */
export type PlanStep =
	| {
			kind: "enable-realtime";
			projectId: string;
			branchId: string;
			branchName: string;
			input?: ConfigureRealtimeInput;
	  }
	| {
			kind: "update-realtime";
			projectId: string;
			branchId: string;
			branchName: string;
			input: Required<ConfigureRealtimeInput>;
	  }
	| {
			kind: "disable-realtime";
			projectId: string;
			branchId: string;
			branchName: string;
	  }
	| {
			kind: "update-branch-ttl";
			projectId: string;
			branchId: string;
			branchName: string;
			expiresAt: string | null;
	  }
	| {
			kind: "update-branch-protected";
			projectId: string;
			branchId: string;
			branchName: string;
			protected: boolean;
	  }
	| {
			kind: "update-endpoint";
			projectId: string;
			branchName: string;
			endpointId: string;
			settings: ComputeSettings;
	  }
	| {
			kind: "enable-auth";
			projectId: string;
			branchId: string;
			branchName: string;
			databaseName?: string;
			requireCreate?: boolean;
	  }
	| ({
			kind: "update-auth";
			projectId: string;
			branchId: string;
			branchName: string;
			onCreate: boolean;
	  } & AuthUpdate)
	| {
			kind: "enable-data-api";
			projectId: string;
			branchId: string;
			branchName: string;
			databaseName: string;
			/** Create-time auth wiring + initial settings from the policy. */
			input?: EnableDataApiInput;
	  }
	| {
			kind: "update-data-api";
			projectId: string;
			branchId: string;
			branchName: string;
			databaseName: string;
			settings: DataApiSettings;
	  }
	| {
			kind: "disable-data-api";
			projectId: string;
			branchId: string;
			branchName: string;
			databaseName: string;
	  }
	| {
			kind: "enable-search";
			projectId: string;
			branchId: string;
			branchName: string;
			databaseName: string;
			/** The Lakebase Search extensions that are not installed yet. */
			extensions: string[];
	  }
	| {
			kind: "disable-search";
			projectId: string;
			branchId: string;
			branchName: string;
			databaseName: string;
			/** The installed Lakebase Search extensions. */
			extensions: string[];
	  }
	| {
			kind: "create-bucket";
			projectId: string;
			branchId: string;
			branchName: string;
			bucketName: string;
			accessLevel: BucketAccessLevel;
	  }
	| {
			/**
			 * Deploy code to a function. Planned for every desired function — deployments are
			 * versioned and the newest becomes active, so a push ships the current source each
			 * time. Neon has no separate "create function" endpoint: the first deployment to a
			 * slug creates the function. `functionExists` therefore only drives whether this
			 * surfaces as a `create` (first deploy) or an `update` (re-deploy).
			 */
			kind: "deploy-function";
			projectId: string;
			branchId: string;
			branchName: string;
			fn: ResolvedFunctionConfig;
			/** Whether the function already existed remotely when the plan was computed. */
			functionExists: boolean;
			/**
			 * Present when the listed display name differs from `fn.name`, and reported as
			 * a `name` change. A deployment carries no name, so apply sets `fn.name` after
			 * every deploy. `current` is the slug for a function the deploy will create.
			 */
			rename?: { current: string; desired: string };
	  }
	| {
			kind: "create-trigger";
			projectId: string;
			branchId: string;
			branchName: string;
			functionSlug: string;
			trigger: ResolvedFunctionTrigger;
	  }
	| {
			kind: "update-trigger";
			projectId: string;
			branchId: string;
			branchName: string;
			triggerId: string;
			functionSlug: string;
			trigger: ResolvedFunctionTrigger;
			changes: TriggerFieldChange[];
	  }
	| {
			kind: "register-custom-domain";
			projectId: string;
			branchId: string;
			branchName: string;
			functionSlug: string;
			domain: string;
	  }
	| {
			kind: "retarget-custom-domain";
			projectId: string;
			branchId: string;
			branchName: string;
			functionSlug: string;
			previousSlug: string;
			domain: string;
	  };

export interface RemoteServiceState {
	databaseName: string;
	authEnabled: boolean;
	authSettings?: NeonAuthSettingsSnapshot;
	dataApiEnabled: boolean;
	/**
	 * Current Data API runtime settings, when the integration is enabled and the API reports
	 * them (SubZero only). `null`/absent means "not reported" — settings drift can't be
	 * computed, so no update step is planned.
	 */
	dataApiSettings?: DataApiSettings | null;
}

/**
 * Snapshot of the branch's current Preview-feature state. Absent (`undefined`) when the
 * policy has no `preview` block — `pushConfig` only fetches this when needed.
 */
export interface RemotePreviewState {
	buckets: NeonBucketSnapshot[];
	functions: NeonFunctionSnapshot[];
	triggers: NeonTriggerSnapshot[];
	/** Absent on pre-feature snapshots; treated as none. */
	customDomains?: NeonCustomDomainSnapshot[];
}

export interface RemoteState {
	projectId: string;
	branch: NeonBranchSnapshot;
	endpoint?: NeonEndpointSnapshot;
	/** Present when the policy manages Realtime. */
	realtime?: NeonRealtimeSnapshot;
	/** Present when the policy sets `search`. */
	search?: RemoteSearchState;
	services: RemoteServiceState;
	preview?: RemotePreviewState;
}

export interface RemoteSearchState {
	databaseName: string;
	/** The Lakebase Search extensions the database can install. */
	extensions: NeonExtensionSnapshot[];
	/** Postgres major version, for the error when an extension is unavailable. */
	pgVersion?: number;
}

export interface DiffOptions {
	/**
	 * Apply mutable drift on the selected branch as plan steps instead of conflicts.
	 * Default: `false`.
	 */
	updateExisting: boolean;
	resendAuthSecrets?: boolean;
}

export interface DiffResult {
	plan: PlanStep[];
	conflicts: ConflictReport[];
	notices?: string[];
}

/**
 * Diff desired branch policy against the selected remote branch. Pure function.
 */
export function diffConfig(
	config: ResolvedBranchConfig,
	remote: RemoteState,
	options: DiffOptions,
): DiffResult {
	const conflicts: ConflictReport[] = [];
	const plan: PlanStep[] = [];
	diffBranchConfig({ config, remote, options, plan, conflicts });
	diffRealtime({ config, remote, options, plan, conflicts });
	diffServices({ config, remote, options, plan, conflicts });
	diffSearch({ config, remote, options, plan, conflicts });
	diffPreview({ config, remote, options, plan, conflicts });
	const plugins = config.authSettings?.plugins;
	if (
		remote.branch.parentId &&
		(plugins?.mcp || plugins?.oauthProvider !== undefined)
	) {
		return {
			plan,
			conflicts,
			notices: [
				`Skipped ${plugins.mcp ? "auth.plugins.mcp" : "auth.plugins.oauthProvider"}${plugins.cimd !== undefined ? " and auth.plugins.cimd" : ""} on ${remote.branch.name}: Neon supports the OAuth provider only on root branches.`,
			],
		};
	}
	return { plan, conflicts };
}

function diffSearch(args: {
	config: ResolvedBranchConfig;
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}): void {
	const { config, remote, options, plan, conflicts } = args;
	const policy = config.searchPolicy ?? "omitted";
	if (policy === "omitted") return;
	const state = remote.search;
	if (state === undefined) {
		throw new Error(
			"diffConfig: the policy sets `search`, but the remote state has no `search` snapshot.",
		);
	}
	const target = {
		projectId: remote.projectId,
		branchId: remote.branch.id,
		branchName: remote.branch.name,
		databaseName: state.databaseName,
	};
	const installed = LAKEBASE_SEARCH_EXTENSIONS.filter((name) =>
		state.extensions.some(
			(ext) => ext.name === name && ext.installedVersion !== undefined,
		),
	);

	if (policy === "disabled") {
		if (installed.length === 0) return;
		if (options.updateExisting) {
			plan.push({
				kind: "disable-search",
				...target,
				extensions: [...installed].reverse(),
			});
		} else {
			conflicts.push({
				kind: "branch",
				identifier: remote.branch.name,
				field: "search",
				current: `installed (${installed.join(", ")} in ${state.databaseName})`,
				desired: false,
				reason: `Lakebase Search would be removed from database "${state.databaseName}" (DROP EXTENSION ${installed.join(", ")}). Pass \`updateExisting: true\` (SDK) or \`--update-existing\` (CLI) to apply.`,
			});
		}
		return;
	}

	const missing = LAKEBASE_SEARCH_EXTENSIONS.filter(
		(name) => !installed.includes(name),
	);
	if (missing.length === 0) return;
	const unavailable = missing.filter(
		(name) => !state.extensions.some((ext) => ext.name === name),
	);
	if (unavailable.length > 0) {
		const version =
			state.pgVersion === undefined
				? ""
				: ` This project runs Postgres ${state.pgVersion}.`;
		conflicts.push({
			kind: "branch",
			identifier: remote.branch.name,
			field: "search",
			current: "unavailable",
			desired: true,
			reason: `The branch's Postgres does not offer ${unavailable.join(", ")}. Lakebase Search requires Postgres 16 or later.${version}`,
		});
		return;
	}
	plan.push({ kind: "enable-search", ...target, extensions: [...missing] });
}

function diffRealtime(args: {
	config: ResolvedBranchConfig;
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}): void {
	const { config, remote, options, plan, conflicts } = args;
	const policy = config.realtimePolicy ?? "omitted";
	if (policy === "omitted") return;
	const state = remote.realtime ?? { enabled: false, pending: false };

	if (policy === "disabled") {
		if (!state.enabled) return;
		if (options.updateExisting) {
			plan.push({
				kind: "disable-realtime",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
			});
		} else {
			conflicts.push({
				kind: "branch",
				identifier: remote.branch.name,
				field: "preview.realtime",
				current: true,
				desired: false,
				reason: "Existing Realtime would be disabled. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
			});
		}
		return;
	}

	const allowedOrigins = config.realtime?.allowedOrigins;
	if (!state.enabled) {
		plan.push({
			kind: "enable-realtime",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
			...(allowedOrigins !== undefined
				? { input: { allowedOrigins: [...allowedOrigins] } }
				: {}),
		});
		return;
	}

	if (
		allowedOrigins === undefined ||
		originsEqual(allowedOrigins, state.allowedOrigins)
	) {
		return;
	}
	if (options.updateExisting) {
		plan.push({
			kind: "update-realtime",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
			input: { allowedOrigins: [...allowedOrigins] },
		});
	} else {
		conflicts.push({
			kind: "branch",
			identifier: remote.branch.name,
			field: "preview.realtime.allowedOrigins",
			current: state.allowedOrigins,
			desired: allowedOrigins,
			reason: "Existing Realtime has different allowed origins. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
		});
	}
}

function originsEqual(
	desired: readonly string[],
	current: readonly string[] | undefined,
): boolean {
	if (current === undefined) return false;
	const left = canonicalOrigins(desired);
	const right = canonicalOrigins(current);
	return (
		left.length === right.length &&
		left.every((origin, index) => origin === right[index])
	);
}

/** The Neon API stores `["*"]` as `[]`; both allow every origin. */
function canonicalOrigins(origins: readonly string[]): string[] {
	return origins.length === 1 && origins[0] === "*"
		? []
		: [...origins].sort();
}

/**
 * Data API teardown requires explicit `dataApi: false` so omission remains non-destructive.
 *
 * The AI Gateway is intentionally NOT planned here: it is always available on a branch
 * (credential-gated, not per-branch provisioned), so `preview.aiGateway` produces no plan
 * step — it only drives the branch credential's `ai_gateway:invoke` scope and the gateway
 * env vars (`@neon/env`). There is nothing to create, and nothing to probe.
 *
 * Functions are always (re-)deployed: deployments are versioned and the newest becomes
 * active, so each push ships the current source. There is no separate create step — Neon
 * creates the function on its first deployment — so a single `deploy-function` step is
 * emitted per desired function, carrying `functionExists` so the apply can report it as a
 * create (first deploy) or an update (re-deploy).
 */
function diffPreview(args: {
	config: ResolvedBranchConfig;
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}): void {
	const { config, remote, options, plan, conflicts } = args;
	const preview = config.preview;
	if (!preview) return;
	// `remote.preview` is only fetched when the policy has a preview block; treat a missing
	// snapshot as "nothing exists yet" so the diff is still well-defined.
	const state: RemotePreviewState = remote.preview ?? {
		buckets: [],
		functions: [],
		triggers: [],
	};
	const customDomains = state.customDomains ?? [];

	for (const bucket of preview.buckets) {
		if (state.buckets.some((b) => b.name === bucket.name)) continue;
		plan.push({
			kind: "create-bucket",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
			bucketName: bucket.name,
			accessLevel: bucket.access,
		});
	}

	for (const fn of preview.functions) {
		const existing = state.functions.find((f) => f.slug === fn.slug);
		// A function keeps the runtime it was first deployed with; changing language means a
		// new function. Refused here, so apply stops before packaging or changing anything.
		if (
			existing?.runtime !== undefined &&
			existing.runtime !== fn.runtime
		) {
			conflicts.push({
				kind: "branch",
				identifier: fn.slug,
				field: "runtime",
				current: existing.runtime,
				desired: fn.runtime,
				reason: `function "${fn.slug}" is deployed as ${existing.runtime}, but neon.ts makes it ${fn.runtime}, and a function's runtime can't change. To move it to ${fn.runtime}, add it under a new key in neon.ts, deploy that, and remove "${fn.slug}" once nothing calls it.`,
			});
			continue;
		}
		const currentName = existing?.name ?? fn.slug;
		// The API stores the name trimmed; comparing untrimmed would report a rename on every push.
		const rename =
			fn.name.trim() === currentName
				? undefined
				: { current: currentName, desired: fn.name };
		plan.push({
			kind: "deploy-function",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
			fn,
			functionExists: existing !== undefined,
			...(rename ? { rename } : {}),
		});
		diffFunctionCustomDomains({
			fn,
			customDomains,
			remote,
			options,
			plan,
			conflicts,
		});
	}

	for (const trigger of config.triggers ?? []) {
		const remoteTrigger = state.triggers.find(
			(t) => t.name === trigger.name,
		);
		if (!remoteTrigger) {
			plan.push({
				kind: "create-trigger",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
				functionSlug: trigger.functionSlug,
				trigger,
			});
			continue;
		}
		if (remoteTrigger.type !== trigger.type) {
			conflicts.push({
				kind: "branch",
				identifier: trigger.name,
				field: "trigger",
				current: remoteTrigger.type,
				desired: trigger.type,
				reason: `trigger "${trigger.name}" exists as type ${remoteTrigger.type}; neon.ts declares ${trigger.type}. Delete the remote trigger with \`neon triggers delete\` and apply again.`,
			});
			continue;
		}
		const changes = triggerChanges(trigger, remoteTrigger);
		if (changes.length > 0) {
			plan.push({
				kind: "update-trigger",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
				triggerId: remoteTrigger.triggerId,
				functionSlug: trigger.functionSlug,
				trigger,
				changes,
			});
		}
	}
}

/** One trigger field an update changes. `null` is an unset value (a storage trigger with no prefix). */
export interface TriggerFieldChange {
	field:
		| "functionSlug"
		| "functionPath"
		| "enabled"
		| "cron"
		| "bucketName"
		| "prefix";
	current: string | boolean | null;
	desired: string | boolean | null;
}

/**
 * The fields where `desired` differs from the remote trigger. `enabled` is compared only when
 * the policy sets it: an omitted `enabled` leaves the remote state to `neon triggers enable` /
 * `disable`, and keeps inherited triggers disabled on child branches.
 */
function triggerChanges(
	desired: ResolvedFunctionTrigger,
	remote: NeonTriggerSnapshot,
): TriggerFieldChange[] {
	const changes: TriggerFieldChange[] = [];
	const compare = (
		field: TriggerFieldChange["field"],
		current: string | boolean | undefined,
		next: string | boolean | undefined,
	) => {
		if (current !== next) {
			changes.push({
				field,
				current: current ?? null,
				desired: next ?? null,
			});
		}
	};
	compare("functionSlug", remote.functionSlug, desired.functionSlug);
	compare("functionPath", remote.functionPath, desired.functionPath);
	if (desired.enabled !== undefined) {
		compare("enabled", remote.enabled, desired.enabled);
	}
	if (desired.type === "schedule" && remote.type === "schedule") {
		compare("cron", remote.cron, desired.cron);
	}
	if (
		desired.type === "storage_object_created" &&
		remote.type === "storage_object_created"
	) {
		compare("bucketName", remote.bucketName, desired.bucketName);
		compare("prefix", remote.prefix, desired.prefix);
	}
	return changes;
}

const FUNCTION_CUSTOM_DOMAIN_ENTITY = "function";

function diffFunctionCustomDomains(args: {
	fn: ResolvedFunctionConfig;
	customDomains: NeonCustomDomainSnapshot[];
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}): void {
	const { fn, customDomains, remote, options, plan, conflicts } = args;
	for (const domain of fn.customDomains ?? []) {
		const existing = customDomains.find((d) => d.domain === domain);
		if (!existing) {
			plan.push({
				kind: "register-custom-domain",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
				functionSlug: fn.slug,
				domain,
			});
			continue;
		}
		if (existing.entityType !== FUNCTION_CUSTOM_DOMAIN_ENTITY) {
			conflicts.push({
				kind: "branch",
				identifier: remote.branch.name,
				field: "customDomain",
				current: {
					entityType: existing.entityType,
					entityId: existing.entityId,
				},
				desired: {
					entityType: FUNCTION_CUSTOM_DOMAIN_ENTITY,
					entityId: fn.slug,
				},
				reason: `custom domain "${domain}" is registered to entity type "${existing.entityType}", which neon.ts cannot retarget. Delete it with \`neon function domains delete\` or stop declaring it.`,
			});
			continue;
		}
		if (existing.entityId === fn.slug) continue;
		if (options.updateExisting) {
			plan.push({
				kind: "retarget-custom-domain",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
				functionSlug: fn.slug,
				previousSlug: existing.entityId,
				domain,
			});
			continue;
		}
		conflicts.push({
			kind: "branch",
			identifier: remote.branch.name,
			field: "customDomain",
			current: existing.entityId,
			desired: fn.slug,
			reason: `custom domain "${domain}" is registered to function "${existing.entityId}". Pass \`updateExisting: true\` (SDK) or \`--update-existing\` (CLI) to retarget it to "${fn.slug}".`,
		});
	}
}

/**
 * Plan branch-scoped integrations. Enabling is additive (no existing resource to override).
 * The Data API is the one integration that also has a reconcilable *update*: its runtime
 * `settings` can drift once enabled, and reconciling them is an override (gated on
 * `updateExisting`, like compute/TTL/protected). The auth provider / JWKS wiring is fixed at
 * enable time, so it is never updated here. Disabling stays explicit/manual (destructive).
 */
function diffServices(args: {
	config: ResolvedBranchConfig;
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}): void {
	const { config, remote, options, plan, conflicts } = args;
	const state = remote.services;
	const dataApiPolicy =
		config.dataApiPolicy ?? (config.dataApiEnabled ? "enabled" : "omitted");
	let authStep: Extract<PlanStep, { kind: "enable-auth" }> | undefined;
	if (config.authEnabled && !state.authEnabled) {
		authStep = {
			kind: "enable-auth",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
		};
		if (state.databaseName) authStep.databaseName = state.databaseName;
	}
	// A Neon-Auth Data API create checks for Neon Auth on a read replica and creates it when
	// it sees none, so right after `POST /auth` it can miss the new row and answer 409 "Neon Auth
	// already exists for this branch". Creating the Data API first leaves that check nothing to
	// miss; `enableNeonAuth` then reads the primary and returns or creates the branch's Auth.
	const dataApiCreatesAuth =
		dataApiPolicy === "enabled" &&
		!state.dataApiEnabled &&
		config.dataApi?.authProvider === "neon";
	if (authStep && !dataApiCreatesAuth) {
		if (config.authSettings) authStep.requireCreate = true;
		plan.push(authStep);
	}
	if (dataApiPolicy === "enabled") {
		diffDataApi({ config, remote, options, plan, conflicts });
		if (authStep && dataApiCreatesAuth) plan.push(authStep);
	} else if (dataApiPolicy === "disabled" && state.dataApiEnabled) {
		if (options.updateExisting) {
			plan.push({
				kind: "disable-data-api",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
				databaseName: state.databaseName,
			});
		} else {
			conflicts.push({
				kind: "branch",
				identifier: remote.branch.name,
				field: "dataApi",
				current: true,
				desired: false,
				reason: "Existing Data API would be deleted. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
			});
		}
	}
	if (!config.authEnabled || !config.authSettings) return;
	const updates = authUpdates(
		config.authSettings,
		state.authSettings,
		options.updateExisting && options.resendAuthSecrets === true,
		!!remote.branch.parentId,
	);
	for (const update of updates) {
		if (state.authEnabled && !options.updateExisting) {
			for (const change of update.changes) {
				conflicts.push({
					kind: "branch",
					identifier: remote.branch.name,
					...change,
					reason: "Existing Neon Auth settings differ. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
				});
			}
		} else {
			plan.push({
				kind: "update-auth",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName: remote.branch.name,
				onCreate: !state.authEnabled,
				...update,
			});
		}
	}
}

/**
 * Plan the Data API: a first-time **enable** (carrying the create-time auth wiring +
 * settings), or — when it already exists — a **settings update** if the policy's settings
 * drift from the remote. The update is an override: applied as a plan step under
 * `updateExisting`, otherwise reported as a conflict.
 */
function diffDataApi(args: {
	config: ResolvedBranchConfig;
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}): void {
	const { config, remote, options, plan, conflicts } = args;
	const state = remote.services;
	const desired = config.dataApi;

	if (!state.dataApiEnabled) {
		const step: PlanStep = {
			kind: "enable-data-api",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
			databaseName: state.databaseName,
		};
		const input = desired ? enableInputFromResolved(desired) : undefined;
		if (
			input?.authProvider === "neon" &&
			config.authSettings &&
			!state.authEnabled
		)
			input.requireCreate = true;
		if (input) step.input = input;
		plan.push(step);
		return;
	}

	// Already enabled: the only reconcilable change is its runtime settings.
	const desiredSettings = desired?.settings;
	if (!desiredSettings) return;
	if (!dataApiSettingsDiffer(desiredSettings, state.dataApiSettings)) return;

	if (options.updateExisting) {
		plan.push({
			kind: "update-data-api",
			projectId: remote.projectId,
			branchId: remote.branch.id,
			branchName: remote.branch.name,
			databaseName: state.databaseName,
			settings: desiredSettings,
		});
	} else {
		conflicts.push({
			kind: "branch",
			identifier: remote.branch.name,
			field: "dataApi.settings",
			current: state.dataApiSettings ?? undefined,
			desired: desiredSettings,
			reason: "Existing Data API has different settings. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
		});
	}
}

/** Build the create-time {@link EnableDataApiInput} from a resolved Data API config. */
function enableInputFromResolved(
	resolved: ResolvedDataApiConfig,
): EnableDataApiInput {
	const input: EnableDataApiInput = { authProvider: resolved.authProvider };
	if (resolved.jwksUrl !== undefined) input.jwksUrl = resolved.jwksUrl;
	if (resolved.providerName !== undefined)
		input.providerName = resolved.providerName;
	if (resolved.jwtAudience !== undefined)
		input.jwtAudience = resolved.jwtAudience;
	if (resolved.settings) input.settings = resolved.settings;
	return input;
}

/** The camelCase keys of {@link DataApiSettings}, used to compare desired vs remote settings. */
const DATA_API_SETTING_KEYS = [
	"dbAggregatesEnabled",
	"dbAnonRole",
	"dbExtraSearchPath",
	"dbMaxRows",
	"dbSchemas",
	"jwtRoleClaimKey",
	"jwtCacheMaxLifetime",
	"openapiMode",
	"serverCorsAllowedOrigins",
	"serverTimingEnabled",
] as const satisfies ReadonlyArray<keyof DataApiSettings>;

/**
 * Whether the policy's Data API `settings` differ from the remote ones. Only the keys the
 * policy actually set are compared (so unset fields never count as drift). When the remote
 * settings are not reported (`null`/absent — non-SubZero), drift can't be computed and this
 * returns `false` so no spurious update is planned.
 */
function dataApiSettingsDiffer(
	desired: DataApiSettings,
	current: DataApiSettings | null | undefined,
): boolean {
	if (!current) return false;
	for (const key of DATA_API_SETTING_KEYS) {
		if (desired[key] === undefined) continue;
		if (JSON.stringify(desired[key]) !== JSON.stringify(current[key])) {
			return true;
		}
	}
	return false;
}

interface BranchConfigArgs {
	config: ResolvedBranchConfig;
	remote: RemoteState;
	options: DiffOptions;
	plan: PlanStep[];
	conflicts: ConflictReport[];
}

function diffBranchConfig(args: BranchConfigArgs): void {
	const { config, remote, options, plan, conflicts } = args;
	const branchName = remote.branch.name;
	const computeSettings = config.postgres?.computeSettings;

	if (computeSettings) {
		const endpoint = remote.endpoint;
		if (!endpoint) {
			conflicts.push({
				kind: "branch",
				identifier: branchName,
				field: "endpoint",
				current: undefined,
				desired: computeSettings,
				reason: "Branch has no read-write endpoint; cannot apply compute settings.",
			});
		} else {
			const drift = computeDriftBetween(computeSettings, endpoint);
			if (drift) {
				if (options.updateExisting) {
					plan.push({
						kind: "update-endpoint",
						projectId: remote.projectId,
						branchName,
						endpointId: endpoint.id,
						settings: computeSettings,
					});
				} else {
					conflicts.push({
						kind: "branch",
						identifier: branchName,
						field: "computeSettings",
						current: drift.current,
						desired: drift.desired,
						reason: "Existing branch has different compute settings. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
					});
				}
			}
		}
	}

	if (
		config.protected !== undefined &&
		config.protected !== remote.branch.protected
	) {
		if (options.updateExisting) {
			plan.push({
				kind: "update-branch-protected",
				projectId: remote.projectId,
				branchId: remote.branch.id,
				branchName,
				protected: config.protected,
			});
		} else {
			conflicts.push({
				kind: "branch",
				identifier: branchName,
				field: "protected",
				current: remote.branch.protected,
				desired: config.protected,
				reason: "Existing branch has a different `protected` flag. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
			});
		}
	}

	if (config.ttlSeconds !== undefined) {
		const current = remote.branch.expiresAt
			? Math.max(
					0,
					Math.round(
						(Date.parse(remote.branch.expiresAt) - Date.now()) /
							1000,
					),
				)
			: undefined;
		if (
			current === undefined ||
			Math.abs(current - config.ttlSeconds) > 30
		) {
			const expiresAt = new Date(
				Date.now() + config.ttlSeconds * 1000,
			).toISOString();
			if (options.updateExisting) {
				plan.push({
					kind: "update-branch-ttl",
					projectId: remote.projectId,
					branchId: remote.branch.id,
					branchName,
					expiresAt,
				});
			} else {
				conflicts.push({
					kind: "branch",
					identifier: branchName,
					field: "ttl",
					current: remote.branch.expiresAt,
					desired: expiresAt,
					reason: "Existing branch has a different TTL. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
				});
			}
		}
	}
}

function computeDriftBetween(
	desired: ComputeSettings,
	endpoint: NeonEndpointSnapshot,
): {
	current: Partial<ComputeSettings>;
	desired: Partial<ComputeSettings>;
} | null {
	const currentDrift: Partial<ComputeSettings> = {};
	const desiredDrift: Partial<ComputeSettings> = {};
	let drift = false;

	if (
		desired.autoscalingLimitMinCu !== undefined &&
		desired.autoscalingLimitMinCu !== endpoint.autoscalingLimitMinCu
	) {
		currentDrift.autoscalingLimitMinCu = endpoint.autoscalingLimitMinCu;
		desiredDrift.autoscalingLimitMinCu = desired.autoscalingLimitMinCu;
		drift = true;
	}
	if (
		desired.autoscalingLimitMaxCu !== undefined &&
		desired.autoscalingLimitMaxCu !== endpoint.autoscalingLimitMaxCu
	) {
		currentDrift.autoscalingLimitMaxCu = endpoint.autoscalingLimitMaxCu;
		desiredDrift.autoscalingLimitMaxCu = desired.autoscalingLimitMaxCu;
		drift = true;
	}
	if (
		desired.suspendTimeout !== undefined &&
		desired.suspendTimeout !== endpoint.suspendTimeout
	) {
		currentDrift.suspendTimeout = endpoint.suspendTimeout;
		desiredDrift.suspendTimeout = desired.suspendTimeout;
		drift = true;
	}
	return drift ? { current: currentDrift, desired: desiredDrift } : null;
}
