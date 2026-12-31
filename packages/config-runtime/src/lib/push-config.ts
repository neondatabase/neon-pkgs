import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { dirname } from "node:path";
import {
	type AppliedChange,
	type AuthConfig,
	assertAuthCredentials,
	assertFunctionEnv,
	authoredFunctions,
	authUpdates,
	type BranchTarget,
	type Config,
	type ConflictReport,
	type CreateTriggerInput,
	createNeonApiFromOptions,
	diffConfig,
	ErrorCode,
	type FunctionBundle,
	type FunctionEnvTarget,
	isPlatformError,
	LAKEBASE_SEARCH_EXTENSIONS,
	type NeonApi,
	type NeonBranchSnapshot,
	type NeonCustomDomainSnapshot,
	type NeonFunctionDeploymentSnapshot,
	type NeonFunctionSnapshot,
	type PlanStep,
	PlatformError,
	PushAbortedError,
	PushConflictError,
	type PushResult,
	packagesToStage,
	type RemotePreviewState,
	type RemoteSearchState,
	type RemoteServiceState,
	type RemoteState,
	type ResolvedBranchConfig,
	type ResolvedFunctionConfig,
	type ResolvedFunctionTrigger,
	type ResolvedPreviewConfig,
	resolveConfig,
	resolveFunctionEnv,
	type UpdateTriggerInput,
} from "@neon/config";
import {
	branchCacheDir,
	bundleDigest,
	completedDeployment,
	deploymentDigest,
	forgetDeployments,
	type InjectedServices,
	markDeployed,
	readDeployment,
	recordDeployment,
} from "./function-cache.js";
import { zipFunctionFiles } from "./function-zip.js";
import { searchDatabaseName } from "./search-database.js";

// Eager loading would evaluate esbuild for callers that provide their own bundler.
const makeDefaultBundleFunction =
	(
		onWarning: (message: string) => void,
		cacheDir: string | undefined,
	): NonNullable<PushConfigOptions["bundleFunction"]> =>
	async (fn) => {
		const { buildFunctionFiles } = await import("./function-bundle.js");
		return buildFunctionFiles(fn, {
			onWarning,
			...(cacheDir ? { functionCacheDir: dirname(cacheDir) } : {}),
		});
	};

export interface PushConfigOptions {
	/**
	 * Neon project id. **Required** — the management API addresses every branch through
	 * its project, so there is no way to push without it. `pushConfig` never creates a
	 * project; resolve the id yourself (e.g. via neonctl) and pass it in.
	 */
	projectId: string;
	/**
	 * Neon branch id (`br-…`). **Required.** `pushConfig` never creates a branch — it must
	 * already exist on the project. Resolve names to ids before calling.
	 */
	branchId: string;
	/** Neon API key. Falls back to `NEON_API_KEY` / neonctl credentials. Ignored when `api` is supplied. */
	apiKey?: string;
	/** Neon API base URL. Falls back to `NEON_API_HOST`, then production. */
	apiHost?: string;
	/**
	 * Inject a custom NeonApi adapter. Primarily used by tests; production callers can rely
	 * on the default real adapter built from `apiKey`.
	 */
	api?: NeonApi;
	/**
	 * Whether to evaluate the policy as if the target branch **already exists** (the value of
	 * `branch.exists` passed to the `defineConfig({ branch: (branch) => … })` closure). Defaults to `true`.
	 *
	 * Set to `false` to evaluate the policy as a **branch creation** — used by
	 * {@link createBranch} right after it provisions a new branch, so creation-time tuning
	 * gated on `!branch.exists` (TTL, compute settings, `parent`) actually resolves instead of
	 * hitting the "existing branch, leave as-is" path. Only affects policy evaluation; the
	 * branch must still physically exist on Neon (`pushConfig` never creates one).
	 */
	branchExists?: boolean;
	/**
	 * Auto-confirm overriding existing remote settings.
	 *
	 * When `true`, mutable drift on the selected branch (TTL, `protected` flag, compute
	 * settings) is applied as actual mutations and the override-confirm prompt is
	 * skipped. When `false` (default) the behaviour depends on whether `confirm` is
	 * supplied:
	 *   - With `confirm`: the callback is asked whether to apply the override.
	 *   - Without `confirm`: drift is reported as a `PushConflictError` (legacy
	 *     non-interactive default — preserved so programmatic SDK callers don't
	 *     silently start mutating remote state).
	 */
	updateExisting?: boolean;
	/** With `updateExisting`, resend declared masked credentials even if other fields match. Defaults to true. */
	resendAuthSecrets?: boolean;
	/**
	 * Auto-confirm pushing to a protected branch.
	 *
	 * When `true`, no protected-branch confirmation is asked. When `false` (default):
	 *   - With `confirm`: the callback is asked.
	 *   - Without `confirm`: the push proceeds (legacy SDK default).
	 */
	allowProtectedBranch?: boolean;
	/**
	 * Optional confirmation callback. Invoked once with a single context object before
	 * any mutations run when the push needs confirmation: pushing to a protected
	 * branch (unless `allowProtectedBranch` is `true`) and/or applying mutable drift
	 * (unless `updateExisting` is `true`).
	 *
	 * Both prompts collapse into a single callback invocation when both apply, so the
	 * CLI can render one combined "are you sure?" prompt.
	 *
	 * Resolves to `true` to proceed, `false` to abort with {@link PushAbortedError}.
	 *
	 * Never invoked on `dryRun`.
	 */
	confirm?: (context: PushConfirmContext) => boolean | Promise<boolean>;
	/**
	 * Runs once after {@link confirm} approves (or was not needed) and before the first
	 * mutation or function bundle. A throw aborts the push with nothing changed by it.
	 * Never invoked on `dryRun`.
	 */
	beforeMutations?: () => void | Promise<void>;
	/** Return a ZIP to upload as-is, or a file map to compress only on upload. */
	bundleFunction?: (
		fn: ResolvedFunctionConfig,
	) => Promise<FunctionBundle | Uint8Array>;
	/** Private directory for comparing local bundles with active deployments. When set,
	 * dry runs can invoke bundleFunction to check a previous upload. */
	functionCacheDir?: string;
	/**
	 * Wait for every function deployment this push submits to finish building, and throw
	 * when one fails or does not complete in time. Defaults to `true`. With `false`, the
	 * push returns once each deployment is accepted, and a new function's URL answers 404
	 * until its build finishes. Retargeting a custom domain always waits for its function.
	 */
	waitForFunctionBuilds?: boolean;
	/** Called once with the function slugs before waiting for their builds. */
	onWaitForFunctionBuilds?: (slugs: readonly string[]) => void;
	/**
	 * When `true`, compute the full plan against the live remote state but **do not
	 * execute any mutations**. The resulting `PushResult.applied` array records every
	 * change that *would* run on a real push (with the same action / identifier / details
	 * shape, so the existing CLI summary formatter just works), and conflicts are
	 * reported instead of thrown.
	 *
	 * Used by `plan(config, branchId)` and any caller that wants a "would this push do
	 * something dangerous?" check before invoking `pushConfig` for real.
	 */
	dryRun?: boolean;
}

/**
 * Context handed to a {@link PushConfigOptions.confirm} callback. Both flags can be
 * `true` simultaneously when the push targets a protected branch *and* would override
 * existing settings — render a single combined prompt covering both reasons.
 */
export interface PushConfirmContext {
	/** Name of the target branch on Neon. */
	branchName: string;
	/**
	 * `true` when the target branch has the `protected` flag on Neon and the caller
	 * did not pass `allowProtectedBranch: true`.
	 */
	protectedBranch: boolean;
	/**
	 * `true` when the plan would override existing remote settings (TTL, `protected`
	 * flag, compute settings on an existing endpoint) and the caller did not pass
	 * `updateExisting: true`. Additive operations (enabling Neon Auth / Data API for
	 * the first time) are **not** counted here — those are unambiguous and never
	 * prompt.
	 */
	overrideUpdates: boolean;
	/**
	 * The settings that would be overridden, as current → desired, so the caller can show
	 * what it is asking about. Empty when only {@link protectedBranch} applies.
	 */
	overrides: readonly ConflictReport[];
}

/** Add each function's resolved declared env to its literal env. */
function withDeployFunctionEnv(
	resolved: ResolvedBranchConfig,
	target: FunctionEnvTarget,
): ResolvedBranchConfig {
	if (!resolved.preview) return resolved;
	return {
		...resolved,
		preview: {
			...resolved.preview,
			functions: resolved.preview.functions.map((fn) => ({
				...fn,
				env: {
					...fn.env,
					...resolveFunctionEnv(fn.envVars, target).env,
				},
			})),
		},
	};
}

function functionEnvParts(fn: ResolvedFunctionConfig): {
	environment: Record<string, string>;
	config: Record<string, string>;
} {
	const environment: Record<string, string> = {};
	const config: Record<string, string> = {};
	for (const [key, value] of Object.entries(fn.env)) {
		if (fn.envVars?.[key]?.type === "config") config[key] = value;
		else environment[key] = value;
	}
	return { environment, config };
}

function setAndUnsetKeys(env: Record<string, string>): {
	set: string[];
	unset: string[];
} {
	const keys = Object.keys(env).sort();
	return {
		set: keys.filter((key) => env[key] !== ""),
		unset: keys.filter((key) => env[key] === ""),
	};
}

/**
 * The env key names a function deployment sends, split by whether the deploy API sets them or
 * removes them (`""`), with config variables apart from secrets. Values stay out: `details`
 * reaches `-o json` output and hooks.
 */
function functionEnvDetails(fn: ResolvedFunctionConfig): {
	envSet: string[];
	envUnset: string[];
	configSet?: string[];
	configUnset?: string[];
} {
	const { environment, config } = functionEnvParts(fn);
	const secrets = setAndUnsetKeys(environment);
	if (Object.keys(config).length === 0) {
		return { envSet: secrets.set, envUnset: secrets.unset };
	}
	const configKeys = setAndUnsetKeys(config);
	return {
		envSet: secrets.set,
		envUnset: secrets.unset,
		configSet: configKeys.set,
		configUnset: configKeys.unset,
	};
}

/**
 * Push a Neon branch policy to a specific project + branch.
 *
 * Filesystem- and env-agnostic: the caller supplies an already-validated `Config` object
 * (from `defineConfig` / `loadConfigFromFile`) and explicit `projectId` + `branch` in
 * `options`. `pushConfig` performs no `.neon` lookups and reads no `NEON_*` env vars except the API credential/host resolution documented on `apiKey`/`apiHost` and `NEON_FUNCTIONS_POLL_INTERVAL_MS`/`NEON_FUNCTIONS_POLL_TIMEOUT_MS`, which pace the wait for function builds.
 *
 * It will **not** create a project or branch — both must already exist on Neon.
 */
export async function pushConfig(
	config: Config,
	options: PushConfigOptions,
): Promise<PushResult> {
	assertDeployableAuth(config.auth);
	const api = options.api ?? createApiFromOptions(options);
	const projectId = options.projectId;

	const warnings: string[] = [];

	const dryRun = options.dryRun === true;
	const updateExisting = options.updateExisting === true;
	const allowProtectedBranch = options.allowProtectedBranch === true;

	// Same scheduling as `pullConfig`: independent reads start together and are awaited in
	// the order they used to run, so the first error reported is unchanged.
	const projectRead = started(() => api.getProject(projectId));
	const listsRead = started(() =>
		Promise.all([
			handled(api.listBranches(projectId)),
			handled(api.listEndpoints(projectId)),
		]),
	);
	const remoteProject = await projectRead;
	const [branches, endpoints] = await listsRead;
	const branch = resolveRemoteBranch(options.branchId, branches);
	const target: BranchTarget = {
		name: branch.name,
		id: branch.id,
		exists: options.branchExists !== false,
		...(branch.parentId ? { parentId: branch.parentId } : {}),
		isDefault: branch.isDefault,
		isProtected: branch.protected,
		...(branch.expiresAt ? { expiresAt: branch.expiresAt } : {}),
	};
	assertFunctionEnv(config, target);
	const resolved = withDeployFunctionEnv(
		resolveConfig(config, target),
		target,
	);
	if (resolved.authSettings) requireAuthApi(api);
	const realtimeApi = hasRealtimePolicy(resolved)
		? requireRealtimeApi(api)
		: undefined;
	const realtimeRead = realtimeApi
		? started(() =>
				realtimeApi.getProjectBranchRealtime(
					remoteProject.id,
					branch.id,
				),
			)
		: undefined;
	const extensionApi = hasSearchPolicy(resolved)
		? requireExtensionApi(api)
		: undefined;
	const searchRead = extensionApi
		? started(async (): Promise<RemoteSearchState> => {
				const databaseName = await pickSearchDatabaseName(
					api,
					remoteProject.id,
					branch,
				);
				const extensions = await extensionApi.listDatabaseExtensions(
					remoteProject.id,
					branch.id,
					databaseName,
					LAKEBASE_SEARCH_EXTENSIONS,
				);
				return {
					databaseName,
					extensions,
					pgVersion: remoteProject.pgVersion,
				};
			})
		: undefined;
	const servicesRead = started(() =>
		resolveServiceState({
			api,
			projectId: remoteProject.id,
			branch,
			wantsAuth: resolved.authEnabled,
			authSettings: resolved.authSettings,
			wantsDataApi:
				resolved.dataApiEnabled ||
				resolved.dataApiPolicy === "disabled",
		}),
	);
	const cacheDir = options.functionCacheDir
		? branchCacheDir(options.functionCacheDir, remoteProject.id, branch.id)
		: undefined;
	// Removing the last declaration can remove the entire functions block. Without a local record,
	// such a policy looks like one that never had functions. Checking those too would warn about
	// the functions of other apps on every deploy.
	const checkFunctions =
		authoredFunctions(config) !== undefined ||
		(cacheDir !== undefined && existsSync(cacheDir));
	const desiredPreview = resolved.preview;
	const previewRead =
		desiredPreview || checkFunctions
			? started(() =>
					resolvePreviewState({
						api,
						projectId: remoteProject.id,
						branchId: branch.id,
						desired: desiredPreview ?? {
							functions: [],
							buckets: [],
							aiGatewayEnabled: false,
						},
						checkFunctions,
						warnings,
						wantsTriggers: (resolved.triggers?.length ?? 0) > 0,
					}),
				)
			: undefined;
	const services = await servicesRead;
	const remote: RemoteState = {
		projectId: remoteProject.id,
		branch,
		endpoint: endpoints.find(
			(ep) => ep.type === "read_write" && ep.branchId === branch.id,
		),
		services,
	};
	if (realtimeRead) {
		remote.realtime = await realtimeRead;
	}
	if (searchRead) {
		remote.search = await searchRead;
	}
	if (previewRead) {
		remote.preview = await previewRead;
	}
	// Always compute the plan with `updateExisting: true` so we can see what *would* be
	// overridden. The decision of whether to apply / prompt / fail is gated below using
	// the recorded steps.
	const diff = diffConfig(resolved, remote, {
		updateExisting: true,
		resendAuthSecrets:
			updateExisting && options.resendAuthSecrets !== false,
	});
	const overrideSteps = diff.plan.filter(isOverrideStep);
	const needsOverrideConfirm = overrideSteps.length > 0 && !updateExisting;
	const needsProtectedConfirm = branch.protected && !allowProtectedBranch;

	if (!dryRun && diff.conflicts.length > 0) {
		throw new PushConflictError(diff.conflicts);
	}

	const needsConfirm =
		!dryRun && (needsOverrideConfirm || needsProtectedConfirm);
	if (needsConfirm) {
		if (options.confirm) {
			const ok = await options.confirm({
				branchName: branch.name,
				protectedBranch: needsProtectedConfirm,
				overrideUpdates: needsOverrideConfirm,
				// The non-overriding diff reports exactly the drift as conflicts; the
				// override-able plan above has already ruled out every other conflict.
				overrides: needsOverrideConfirm
					? diffConfig(resolved, remote, { updateExisting: false })
							.conflicts
					: [],
			});
			if (!ok) {
				const reasons: ("protected-branch" | "override-updates")[] = [];
				if (needsProtectedConfirm) reasons.push("protected-branch");
				if (needsOverrideConfirm) reasons.push("override-updates");
				throw new PushAbortedError(branch.name, reasons);
			}
		} else if (needsOverrideConfirm) {
			// Legacy non-interactive fallback: surface the would-be drift as a
			// `PushConflictError` so programmatic callers that skipped both
			// `updateExisting` and `confirm` see the previous fail-fast behavior.
			const legacy = diffConfig(resolved, remote, {
				updateExisting: false,
			});
			throw new PushConflictError(legacy.conflicts);
		}
		// Protected branch + no confirm callback: legacy default proceeds without
		// any extra check (no programmatic regression).
	}

	if (!dryRun) await options.beforeMutations?.();

	// A confirmation or build hook can outlive the deployment we first listed.
	// Refresh only function steps so the approved branch changes stay fixed.
	if (
		!dryRun &&
		cacheDir &&
		remote.preview &&
		((needsConfirm && options.confirm) || options.beforeMutations) &&
		diff.plan.some(
			(step) => step.kind === "deploy-function" && step.functionExists,
		)
	) {
		remote.preview.functions = await api.listBranchFunctions(
			remote.projectId,
			branch.id,
		);
		const latest = diffConfig(resolved, remote, { updateExisting: true });
		if (latest.conflicts.length > 0) {
			throw new PushConflictError(latest.conflicts);
		}
		const refreshed = new Map<string, DeployFunctionStep>();
		for (const step of latest.plan) {
			if (step.kind === "deploy-function")
				refreshed.set(step.fn.slug, step);
		}
		diff.plan = diff.plan.map((step) =>
			step.kind === "deploy-function"
				? (refreshed.get(step.fn.slug) ?? step)
				: step,
		);
	}
	const functions = new Map(
		remote.preview?.functions.map((fn) => [fn.slug, fn]),
	);
	const declared = new Set(desiredPreview?.functions.map((fn) => fn.slug));
	for (const slug of functions.keys()) {
		if (!declared.has(slug)) {
			warnings.push(
				`Function "${slug}" is on this branch but missing from neon.ts. Another app may own it. If you no longer need it, delete it with: neon functions delete ${slug} --project-id ${remote.projectId} --branch ${branch.id}`,
			);
		}
	}

	// Data API creation can provision Auth itself, so its subsequent Auth 409
	// cannot distinguish that default from a concurrent deploy during confirmation.
	if (
		!dryRun &&
		resolved.authSettings &&
		!services.authEnabled &&
		!services.dataApiEnabled &&
		resolved.dataApi?.authProvider === "neon" &&
		(await api.getNeonAuth(projectId, branch.id))
	) {
		throw new PlatformError(
			ErrorCode.Conflict,
			`Neon Auth is already enabled on ${branch.id}. Run \`neon config plan\` again to review the existing settings.`,
		);
	}

	const applied: AppliedChange[] = [
		{ kind: "branch", action: "noop", identifier: branch.name },
	];

	const branchById = new Map(branches.map((b) => [b.id, b] as const));
	const branchByName = new Map(branches.map((b) => [b.name, b] as const));
	const ctx: ApplyContext = {
		api,
		services: resolved,
		authSettings: resolved.authSettings,
		currentAuth: services.authSettings,
		remoteProjectId: remoteProject.id,
		dataApiSettings: services.dataApiSettings,
		branchById,
		branchByName,
		bundleFunction: options.bundleFunction,
		deploymentIdBySlug: new Map(),
		warnings,
	};

	const retargets = new Set(
		diff.plan.flatMap((step) =>
			step.kind === "retarget-custom-domain" ? [step.functionSlug] : [],
		),
	);
	// Neon injects the variables of these services when a function instance starts, and replaces
	// running instances about 90 seconds after a change. A new deployment has them at once, so a
	// deploy that changes a service uploads. A service changed elsewhere needs no upload.
	const injectedEnvChanges = diff.plan.some(
		(step) =>
			step.kind === "enable-auth" ||
			step.kind === "enable-data-api" ||
			step.kind === "disable-data-api" ||
			step.kind === "enable-realtime" ||
			step.kind === "disable-realtime",
	);
	// When a later step fails, the retry sees the service as unchanged and has to upload anyway.
	if (!dryRun && cacheDir && injectedEnvChanges) {
		await forgetDeployments(cacheDir);
	}
	const runStep = async (step: PlanStep, context: ApplyContext) => {
		if (step.kind !== "deploy-function") {
			return dryRun
				? synthesizeAppliedChange(step)
				: applyStep(step, context);
		}
		// Only the hook can tell us what will be in the build directory.
		if (dryRun && config.experimental?.hooks?.deploy?.before) {
			return synthesizeAppliedChange(step);
		}
		return reconcileFunction(
			step,
			context,
			functions.get(step.fn.slug),
			cacheDir,
			dryRun,
			injectedEnvChanges || retargets.has(step.fn.slug),
		);
	};
	if (dryRun) {
		const concurrency = 4;
		for (let i = 0; i < diff.plan.length; i += concurrency) {
			const batch = diff.plan.slice(i, i + concurrency);
			const results = await Promise.all(
				batch.map(async (step) => {
					const stepWarnings: string[] = [];
					const change = await runStep(step, {
						...ctx,
						warnings: stepWarnings,
					});
					return { change, stepWarnings };
				}),
			);
			for (const { change, stepWarnings } of results) {
				applied.push(change);
				warnings.push(...stepWarnings);
			}
		}
	} else {
		let checkedSkipped = false;
		for (const step of diff.plan) {
			// Triggers and domains come after the functions they point at.
			if ("functionSlug" in step && !checkedSkipped) {
				checkedSkipped = true;
				const skipped = skippedFunctions(applied);
				if (skipped.length > 0) {
					assertUnchanged(
						skipped,
						functions,
						await api.listBranchFunctions(projectId, branch.id),
					);
				}
			}
			// The pre-create plan has no live defaults. Replace its estimates immediately after provisioning.
			if (step.kind === "update-auth" && step.onCreate) continue;
			try {
				applied.push(await runStep(step, ctx));
				if (step.kind === "enable-auth" && resolved.authSettings) {
					const live = await requireAuthApi(api).get(
						projectId,
						branch.id,
						resolved.authSettings,
					);
					ctx.currentAuth = live;
					for (const update of authUpdates(
						resolved.authSettings,
						live,
						false,
						!!branch.parentId,
					)) {
						applied.push(
							await applyStep(
								{
									...step,
									kind: "update-auth",
									onCreate: true,
									...update,
								},
								ctx,
							),
						);
					}
				}
			} catch (error) {
				if (
					!resolved.authSettings ||
					(step.kind !== "enable-auth" && step.kind !== "update-auth")
				)
					throw error;
				const completed = applied.filter(
					(change) => change.action !== "noop",
				);
				if (!completed.length) throw error;
				throw new PlatformError(
					isPlatformError(error) ? error.code : ErrorCode.ServerError,
					`${error instanceof Error ? error.message : "Deployment failed."} Review the remaining changes with \`neon config plan\`, then retry \`neon deploy\`. If Auth now exists, confirm overrides or pass --update-existing to apply them and resend masked credentials.`,
					{ details: { applied: completed } },
				);
			}
		}
	}
	if (!dryRun && options.waitForFunctionBuilds !== false) {
		await waitForFunctionBuilds(
			ctx,
			branch.id,
			options.onWaitForFunctionBuilds,
		);
	}

	await finalizeFunctions({
		api,
		projectId: remoteProject.id,
		branchId: branch.id,
		applied,
		functions,
		dryRun,
	});

	const notices = diff.notices ?? [];
	for (const step of diff.plan) {
		if (step.kind !== "update-auth" || step.onCreate) continue;
		for (const { field, resend } of step.changes) {
			if (resend) {
				notices.push(
					`${dryRun ? "Will resend" : "Resent"} ${field} (secret) because Neon masks the stored value.`,
				);
			}
		}
	}
	const result: PushResult = {
		projectId: remoteProject.id,
		branchId: branch.id,
		branchName: branch.name,
		dryRun,
		applied,
		conflicts: diff.conflicts,
		...(notices.length ? { notices } : {}),
		warnings,
	};
	if (remoteProject.orgId) result.orgId = remoteProject.orgId;
	enrichDeclaredCustomDomains({
		result,
		preview: remote.preview,
		functions: resolved.preview?.functions ?? [],
		applied,
		warnings,
	});
	return result;
}

function isOverrideStep(step: PlanStep): boolean {
	return (
		step.kind === "update-branch-ttl" ||
		step.kind === "update-branch-protected" ||
		step.kind === "update-endpoint" ||
		step.kind === "update-realtime" ||
		(step.kind === "update-auth" && !step.onCreate) ||
		step.kind === "disable-realtime" ||
		step.kind === "update-data-api" ||
		step.kind === "disable-data-api" ||
		step.kind === "disable-search" ||
		step.kind === "retarget-custom-domain"
	);
}

/**
 * Build an {@link AppliedChange} from a {@link PlanStep} without calling the Neon API.
 * Used by dry-run mode so callers see the same record shape they would on a live push,
 * just with no side effects. Identifiers are the branch names from the plan; any
 * sub-resource ids (`branchId`, `endpointId`) flow through unchanged when known.
 */
function synthesizeAppliedChange(step: PlanStep): AppliedChange {
	switch (step.kind) {
		case "enable-realtime":
			return {
				kind: "service",
				action: "create",
				identifier: "realtime",
				...(step.input?.allowedOrigins !== undefined
					? { details: { allowedOrigins: step.input.allowedOrigins } }
					: {}),
			};
		case "update-realtime":
			return {
				kind: "service",
				action: "update",
				identifier: "realtime",
				details: {
					field: "allowedOrigins",
					allowedOrigins: step.input.allowedOrigins,
				},
			};
		case "disable-realtime":
			return {
				kind: "service",
				action: "delete",
				identifier: "realtime",
			};
		case "update-branch-ttl":
			return {
				kind: "branch",
				action: "update",
				identifier: step.branchName,
				details: { field: "ttl", expiresAt: step.expiresAt },
			};
		case "update-branch-protected":
			return {
				kind: "branch",
				action: "update",
				identifier: step.branchName,
				details: { field: "protected", protected: step.protected },
			};
		case "update-endpoint":
			return {
				kind: "branch",
				action: "update",
				identifier: step.branchName,
				details: {
					field: "computeSettings",
					endpointId: step.endpointId,
					settings: step.settings,
				},
			};
		case "update-auth":
			return {
				kind: "service",
				action: "update",
				identifier: "auth",
				details: { changes: step.changes },
			};
		case "enable-auth":
			// Pure branch on/off toggle: the target branch is redundant (same on
			// every row) and the database is auto-derived, not policy-chosen — so
			// there is nothing meaningful to surface in the change summary.
			return { kind: "service", action: "create", identifier: "auth" };
		case "enable-data-api":
			return { kind: "service", action: "create", identifier: "dataApi" };
		case "update-data-api":
			return {
				kind: "service",
				action: "update",
				identifier: "dataApi",
				details: { field: "settings", settings: step.settings },
			};
		case "disable-data-api":
			return { kind: "service", action: "delete", identifier: "dataApi" };
		case "enable-search":
		case "disable-search":
			return {
				kind: "service",
				action: step.kind === "enable-search" ? "create" : "delete",
				identifier: "search",
				details: {
					databaseName: step.databaseName,
					extensions: step.extensions,
				},
			};
		case "create-bucket":
			return {
				kind: "service",
				action: "create",
				identifier: `bucket:${step.bucketName}`,
				details: {
					bucketName: step.bucketName,
					accessLevel: step.accessLevel,
				},
			};
		case "deploy-function":
			return {
				kind: "service",
				// The first deployment creates the function; a later one updates it.
				action: step.functionExists ? "update" : "create",
				identifier: `function:${step.fn.slug}`,
				details: {
					slug: step.fn.slug,
					source: step.fn.source,
					runtime: step.fn.runtime,
					...renameChanges(step),
					...functionEnvDetails(step.fn),
				},
			};
		case "create-trigger":
			return {
				kind: "service",
				action: "create",
				identifier: `trigger:${step.functionSlug}:${step.trigger.name}`,
				details: triggerChangeDetails(step.functionSlug, step.trigger),
			};
		case "update-trigger":
			return {
				kind: "service",
				action: "update",
				identifier: `trigger:${step.functionSlug}:${step.trigger.name}`,
				details: {
					...triggerChangeDetails(step.functionSlug, step.trigger),
					changes: step.changes,
				},
			};
		case "register-custom-domain":
			return {
				kind: "service",
				action: "create",
				identifier: `domain:${step.domain}`,
				details: {
					domain: step.domain,
					slug: step.functionSlug,
				},
			};
		case "retarget-custom-domain":
			return {
				kind: "service",
				action: "update",
				identifier: `domain:${step.domain}`,
				details: {
					domain: step.domain,
					slug: step.functionSlug,
					previousSlug: step.previousSlug,
				},
			};
	}
}

type DeployFunctionStep = Extract<PlanStep, { kind: "deploy-function" }>;

function renameChanges(step: DeployFunctionStep): {
	changes?: { field: "name"; current: string; desired: string }[];
} {
	return step.rename ? { changes: [{ field: "name", ...step.rename }] } : {};
}

/**
 * Sets the declared display name after every deploy, not only when the plan saw a
 * different one: the first deployment on a branch of a function inherited from its
 * parent creates the branch's own copy named after the slug, and the function listing
 * does not say which functions are inherited.
 */
async function applyFunctionName(
	step: DeployFunctionStep,
	ctx: ApplyContext,
): Promise<NeonFunctionSnapshot | undefined> {
	if (!ctx.api.updateBranchFunction) {
		if (step.rename) {
			ctx.warnings.push(
				`Function ${JSON.stringify(step.fn.slug)} keeps the name ${JSON.stringify(step.rename.current)}: this NeonApi adapter does not implement updateBranchFunction, so the name ${JSON.stringify(step.rename.desired)} from neon.ts was not applied.`,
			);
		}
		return undefined;
	}
	return ctx.api.updateBranchFunction(
		ctx.remoteProjectId,
		step.branchId,
		step.fn.slug,
		{ name: step.fn.name },
	);
}

async function reconcileFunction(
	step: DeployFunctionStep,
	ctx: ApplyContext,
	remote: NeonFunctionSnapshot | undefined,
	cacheDir: string | undefined,
	dryRun: boolean,
	forceUpload: boolean,
): Promise<AppliedChange> {
	const { fn, branchId } = step;
	// Apply must upload what plan couldn't compare without running a build or installing packages.
	const comparable =
		fn.runtime !== "python314" &&
		typeof fn.bundler !== "function" &&
		packagesToStage(fn.externalPackages ?? []).length === 0;
	const previous =
		cacheDir && comparable && remote && !step.rename && !forceUpload
			? await readDeployment(cacheDir, remote, ctx.warnings)
			: undefined;
	if (dryRun && !previous) {
		return synthesizeAppliedChange(step);
	}

	const bundleFunction =
		ctx.bundleFunction ??
		makeDefaultBundleFunction(
			(message) => ctx.warnings.push(message),
			cacheDir,
		);
	let output: Awaited<ReturnType<typeof bundleFunction>>;
	let hash: string | undefined;
	try {
		output = await bundleFunction(fn);
		hash = cacheDir ? bundleDigest(output) : undefined;
	} catch (error) {
		if (!dryRun) throw error;
		ctx.warnings.push(
			`Could not compare function "${fn.slug}". Planning an upload: ${error}`,
		);
		return synthesizeAppliedChange(step);
	}
	const running = remote && completedDeployment(remote);
	if (
		previous &&
		hash &&
		running &&
		previous ===
			deploymentDigest(fn, hash, remote.id, running, ctx.services)
	) {
		return {
			kind: "service",
			action: "noop",
			identifier: `function:${fn.slug}`,
			details: { slug: fn.slug },
		};
	}
	if (dryRun) return synthesizeAppliedChange(step);

	const bundle = ArrayBuffer.isView(output)
		? output
		: await zipFunctionFiles(fn, output);
	const { environment, config } = functionEnvParts(fn);
	let deployment: NeonFunctionDeploymentSnapshot;
	try {
		deployment = await ctx.api.deployBranchFunction(
			ctx.remoteProjectId,
			branchId,
			fn.slug,
			{
				bundle,
				runtime: fn.runtime,
				environment,
				...(Object.keys(config).length > 0 ? { config } : {}),
			},
		);
	} catch (err) {
		throw rewriteFunctionEnvError(err, {
			slug: fn.slug,
			branchName: step.branchName,
			configKeys: Object.keys(config),
		});
	}
	ctx.deploymentIdBySlug.set(fn.slug, deployment.id);
	if (cacheDir) await markDeployed(cacheDir, ctx.warnings);
	const named = await applyFunctionName(step, ctx);
	// Record the upload only when the name update reports the deployment this call created. If
	// the slug was deleted and recreated in between, the recorded digest would bind this ZIP to
	// the other function's code.
	if (
		cacheDir &&
		hash &&
		named &&
		isSameDeployment(named.currentDeployment, deployment)
	) {
		await recordDeployment(
			cacheDir,
			fn.slug,
			deploymentDigest(fn, hash, named.id, deployment, ctx.services),
			ctx.warnings,
		);
	}
	return {
		kind: "service",
		action: step.functionExists ? "update" : "create",
		identifier: `function:${fn.slug}`,
		details: {
			slug: fn.slug,
			source: fn.source,
			runtime: fn.runtime,
			deploymentId: deployment.id,
			...(named ? renameChanges(step) : {}),
			...functionEnvDetails(fn),
		},
	};
}

function isSameDeployment(
	current: NeonFunctionDeploymentSnapshot | undefined,
	created: NeonFunctionDeploymentSnapshot,
): boolean {
	return (
		current !== undefined &&
		created.createdAt !== undefined &&
		current.id === created.id &&
		current.createdAt === created.createdAt
	);
}

function createApiFromOptions(options: PushConfigOptions): NeonApi {
	return createNeonApiFromOptions("pushConfig", {
		...(options.apiKey ? { apiKey: options.apiKey } : {}),
		...(options.apiHost ? { apiHost: options.apiHost } : {}),
	});
}

function resolveRemoteBranch(
	branchId: string,
	branches: NeonBranchSnapshot[],
): NeonBranchSnapshot {
	const found = branches.find((b) => b.id === branchId);
	if (found) return found;
	throw new PlatformError(
		ErrorCode.BranchNotFound,
		[
			`pushConfig: branch id ${JSON.stringify(branchId)} does not exist on the project.`,
			`Available branches: ${branches.map((b) => `${b.name} (${b.id})`).join(", ") || "(none)"}.`,
			"Pass an existing branch id, or create the branch first with the neonctl CLI.",
		].join(" "),
		{ details: { branchId, available: branches.map((b) => b.id) } },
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

/**
 * Marks a `Promise.all` member's rejection as handled, so a later member's synchronous
 * throw cannot leave it unobserved. `Promise.all` still reports it.
 */
function handled<T>(promise: Promise<T>): Promise<T> {
	promise.catch(() => undefined);
	return promise;
}

/**
 * Pre-fetch the current state of branch-scoped integrations on the selected branch.
 */
async function resolveServiceState(args: {
	api: NeonApi;
	projectId: string;
	branch: NeonBranchSnapshot;
	wantsAuth: boolean;
	authSettings?: AuthConfig;
	wantsDataApi: boolean;
}): Promise<RemoteServiceState> {
	const { api, projectId, branch, wantsAuth, wantsDataApi } = args;
	if (!wantsAuth && !wantsDataApi) {
		return {
			databaseName: "neondb",
			authEnabled: false,
			dataApiEnabled: false,
		};
	}

	const databaseName = await pickServiceDatabaseName(
		api,
		projectId,
		branch.id,
	);

	const authRead = wantsAuth
		? handled(api.getNeonAuth(projectId, branch.id))
		: Promise.resolve(null);
	const [auth, dataApi, authSettings] = await Promise.all([
		authRead,
		wantsDataApi
			? handled(api.getNeonDataApi(projectId, branch.id, databaseName))
			: Promise.resolve(null),
		args.authSettings &&
			authRead.then((auth) => {
				if (!auth) return;
				assertBetterAuth(auth.authProvider, branch.name);
				return requireAuthApi(api).get(
					projectId,
					branch.id,
					args.authSettings,
					auth.appName,
				);
			}),
	]);
	const result: RemoteServiceState = {
		databaseName,
		authEnabled: auth !== null,
		dataApiEnabled: dataApi !== null,
	};
	if (authSettings) result.authSettings = authSettings;
	// Carry the current Data API settings (when reported) so the diff can detect settings
	// drift and plan an update. `null` distinguishes "enabled but not reported" from "absent".
	if (dataApi) result.dataApiSettings = dataApi.settings ?? null;
	return result;
}

/**
 * Fetch the branch state for declared features and previously deployed functions.
 *
 * The AI Gateway is not probed: it is always available (credential-gated, not per-branch
 * provisioned), so `preview.aiGateway` produces no plan step — it only drives the branch
 * credential's `ai_gateway:invoke` scope and the gateway env vars (`@neon/env`).
 */
async function resolvePreviewState(args: {
	api: NeonApi;
	projectId: string;
	branchId: string;
	desired: ResolvedPreviewConfig;
	checkFunctions: boolean;
	warnings: string[];
	wantsTriggers: boolean;
}): Promise<RemotePreviewState> {
	const { api, projectId, branchId, desired, wantsTriggers } = args;
	const wantsCustomDomains = desired.functions.some(
		(fn) => (fn.customDomains?.length ?? 0) > 0,
	);
	const customDomainApi = wantsCustomDomains
		? requireCustomDomainApi(api)
		: undefined;
	const listFunctions = () => {
		if (!args.checkFunctions) return [];
		if (desired.functions.length > 0) {
			return handled(api.listBranchFunctions(projectId, branchId));
		}
		return started(() =>
			api.listBranchFunctions(projectId, branchId),
		).catch((error) => {
			args.warnings.push(
				`Could not check for undeclared functions: ${error}`,
			);
			return [];
		});
	};
	const [buckets, functions, triggers, customDomains] = await Promise.all([
		desired.buckets.length > 0
			? handled(api.listBranchBuckets(projectId, branchId))
			: Promise.resolve([]),
		listFunctions(),
		wantsTriggers
			? handled(api.listBranchTriggers(projectId, branchId))
			: Promise.resolve([]),
		customDomainApi
			? handled(
					customDomainApi.listBranchCustomDomains(
						projectId,
						branchId,
					),
				)
			: Promise.resolve([]),
	]);
	const preview: RemotePreviewState = { buckets, functions, triggers };
	if (wantsCustomDomains) preview.customDomains = customDomains;
	return preview;
}

/**
 * Resolve the database name for a Data API integration. Auto-pick when the branch has
 * exactly one database; otherwise fall back to Neon's default (`neondb`) so the call
 * stays useful even on branches with multiple databases — push doesn't have a way to
 * surface a "pick one" prompt the way `fetchEnv` does.
 */
async function pickServiceDatabaseName(
	api: NeonApi,
	projectId: string,
	branchId: string,
): Promise<string> {
	const databases = await api.listBranchDatabases(projectId, branchId);
	if (databases.length === 1) return databases[0].name;
	const neondb = databases.find((d) => d.name === "neondb");
	if (neondb) return neondb.name;
	return databases[0]?.name ?? "neondb";
}

/** {@link searchDatabaseName}, refusing a branch where it finds none. */
async function pickSearchDatabaseName(
	api: NeonApi,
	projectId: string,
	branch: NeonBranchSnapshot,
): Promise<string> {
	const databases = await api.listBranchDatabases(projectId, branch.id);
	const name = searchDatabaseName(databases);
	if (name !== undefined) return name;
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		databases.length === 0
			? `Branch ${branch.id} has no database to install Lakebase Search in.`
			: `Branch ${branch.id} has ${databases.length} databases and none is named "neondb", so \`search\` can't pick one. Remove \`search\` from neon.ts and run \`CREATE EXTENSION lakebase_vector CASCADE; CREATE EXTENSION lakebase_text;\` in the database your app uses.`,
		{
			details: {
				branch: branch.name,
				databases: databases.map((d) => d.name),
			},
		},
	);
}

interface ApplyContext {
	api: NeonApi;
	services: InjectedServices;
	authSettings?: AuthConfig;
	currentAuth?: RemoteServiceState["authSettings"];
	remoteProjectId: string;
	dataApiSettings: RemoteServiceState["dataApiSettings"];
	branchById: Map<string, NeonBranchSnapshot>;
	branchByName: Map<string, NeonBranchSnapshot>;
	bundleFunction: PushConfigOptions["bundleFunction"];
	deploymentIdBySlug: Map<string, number>;
	warnings: string[];
}

async function applyStep(
	step: Exclude<PlanStep, DeployFunctionStep>,
	ctx: ApplyContext,
): Promise<AppliedChange> {
	switch (step.kind) {
		case "enable-realtime":
		case "update-realtime": {
			await requireRealtimeApi(ctx.api).enableProjectBranchRealtime(
				ctx.remoteProjectId,
				step.branchId,
				step.input,
			);
			return synthesizeAppliedChange(step);
		}
		case "disable-realtime": {
			await requireRealtimeApi(ctx.api).disableProjectBranchRealtime(
				ctx.remoteProjectId,
				step.branchId,
			);
			return synthesizeAppliedChange(step);
		}
		case "enable-search": {
			await requireExtensionApi(ctx.api).createDatabaseExtensions(
				ctx.remoteProjectId,
				step.branchId,
				step.databaseName,
				step.extensions,
			);
			return synthesizeAppliedChange(step);
		}
		case "disable-search": {
			await requireExtensionApi(ctx.api).dropDatabaseExtensions(
				ctx.remoteProjectId,
				step.branchId,
				step.databaseName,
				step.extensions,
			);
			return synthesizeAppliedChange(step);
		}
		case "update-branch-ttl": {
			const updated = await ctx.api.updateBranch(
				ctx.remoteProjectId,
				step.branchId,
				{
					expiresAt: step.expiresAt ?? null,
				},
			);
			ctx.branchById.set(updated.id, updated);
			ctx.branchByName.set(updated.name, updated);
			return {
				kind: "branch",
				action: "update",
				identifier: updated.name,
				details: { field: "ttl", expiresAt: step.expiresAt },
			};
		}
		case "update-branch-protected": {
			const updated = await ctx.api.updateBranch(
				ctx.remoteProjectId,
				step.branchId,
				{ protected: step.protected },
			);
			ctx.branchById.set(updated.id, updated);
			ctx.branchByName.set(updated.name, updated);
			return {
				kind: "branch",
				action: "update",
				identifier: updated.name,
				details: { field: "protected", protected: step.protected },
			};
		}
		case "update-endpoint": {
			const updated = await ctx.api.updateEndpoint(
				ctx.remoteProjectId,
				step.endpointId,
				step.settings,
			);
			return {
				kind: "branch",
				action: "update",
				identifier: step.branchName,
				details: {
					field: "computeSettings",
					endpointId: updated.id,
					settings: step.settings,
				},
			};
		}
		case "update-auth": {
			if (!ctx.authSettings)
				throw new PlatformError(
					ErrorCode.InternalError,
					"Missing auth settings for update-auth.",
				);
			await requireAuthApi(ctx.api).update(
				ctx.remoteProjectId,
				step.branchId,
				step.mutation,
				ctx.authSettings,
				ctx.currentAuth,
			);
			return synthesizeAppliedChange(step);
		}
		case "enable-auth": {
			const auth = await ctx.api.enableNeonAuth(
				ctx.remoteProjectId,
				step.branchId,
				{
					...(step.requireCreate ? { requireCreate: true } : {}),
					...(step.databaseName
						? { databaseName: step.databaseName }
						: {}),
				},
			);
			// A Data API create provisions Neon Auth with a provider picked by a Neon
			// feature flag, which can be the legacy `stack` one.
			if (ctx.authSettings)
				assertBetterAuth(auth.authProvider, step.branchName);
			if (
				auth.authProvider !== undefined &&
				auth.authProvider !== "better_auth"
			) {
				throw new PlatformError(
					ErrorCode.Conflict,
					`Neon Auth on branch ${step.branchName} was set up with the "${auth.authProvider}" provider, and \`auth\` in neon.ts expects "better_auth". Running the push again applies the remaining changes, and Neon Auth keeps the "${auth.authProvider}" provider.`,
				);
			}
			return {
				kind: "service",
				action: "create",
				identifier: "auth",
			};
		}
		case "enable-data-api": {
			await ctx.api.enableProjectBranchDataApi(
				ctx.remoteProjectId,
				step.branchId,
				step.databaseName,
				step.input,
			);
			return {
				kind: "service",
				action: "create",
				identifier: "dataApi",
			};
		}
		case "update-data-api": {
			// PATCH replaces the whole settings object. Keep the plan and
			// receipt limited to policy keys, but send the full snapshot.
			await ctx.api.updateProjectBranchDataApi(
				ctx.remoteProjectId,
				step.branchId,
				step.databaseName,
				{ ...ctx.dataApiSettings, ...step.settings },
			);
			return {
				kind: "service",
				action: "update",
				identifier: "dataApi",
				details: { field: "settings", settings: step.settings },
			};
		}
		case "disable-data-api": {
			await ctx.api.deleteProjectBranchDataApi(
				ctx.remoteProjectId,
				step.branchId,
				step.databaseName,
			);
			return {
				kind: "service",
				action: "delete",
				identifier: "dataApi",
			};
		}
		case "create-bucket": {
			await ctx.api.createBranchBucket(
				ctx.remoteProjectId,
				step.branchId,
				{ name: step.bucketName, accessLevel: step.accessLevel },
			);
			return {
				kind: "service",
				action: "create",
				identifier: `bucket:${step.bucketName}`,
				details: {
					bucketName: step.bucketName,
					accessLevel: step.accessLevel,
				},
			};
		}
		case "create-trigger": {
			await ctx.api.createBranchTrigger(
				ctx.remoteProjectId,
				step.branchId,
				createTriggerInput(step.functionSlug, step.trigger),
			);
			return {
				kind: "service",
				action: "create",
				identifier: `trigger:${step.functionSlug}:${step.trigger.name}`,
				details: triggerChangeDetails(step.functionSlug, step.trigger),
			};
		}
		case "update-trigger": {
			await ctx.api.updateBranchTrigger(
				ctx.remoteProjectId,
				step.branchId,
				step.triggerId,
				updateTriggerInput(step.functionSlug, step.trigger),
			);
			return {
				kind: "service",
				action: "update",
				identifier: `trigger:${step.functionSlug}:${step.trigger.name}`,
				details: {
					...triggerChangeDetails(step.functionSlug, step.trigger),
					changes: step.changes,
				},
			};
		}
		case "register-custom-domain": {
			const methods = requireCustomDomainApi(ctx.api);
			let snapshot: NeonCustomDomainSnapshot;
			try {
				snapshot = await methods.registerBranchCustomDomain(
					ctx.remoteProjectId,
					step.branchId,
					{ domain: step.domain, functionSlug: step.functionSlug },
				);
			} catch (err) {
				throw rewriteCustomDomainConflict(err, step.domain);
			}
			return {
				kind: "service",
				action: "create",
				identifier: `domain:${step.domain}`,
				details: {
					domain: snapshot.domain,
					slug: step.functionSlug,
					cnameTarget: snapshot.cnameTarget,
				},
			};
		}
		case "retarget-custom-domain": {
			const methods = requireCustomDomainApi(ctx.api);
			const deploymentId = ctx.deploymentIdBySlug.get(step.functionSlug);
			if (deploymentId === undefined) {
				throw new PlatformError(
					ErrorCode.ServerError,
					`Cannot retarget a custom domain onto ${JSON.stringify(step.functionSlug)}: this apply did not deploy that function.`,
				);
			}
			await waitForCompletedFunctionDeployment({
				api: ctx.api,
				projectId: ctx.remoteProjectId,
				branchId: step.branchId,
				slug: step.functionSlug,
				deploymentId,
			});
			const observed = (
				await methods.listBranchCustomDomains(
					ctx.remoteProjectId,
					step.branchId,
				)
			).find((item) => item.domain === step.domain);
			if (
				observed === undefined ||
				observed.entityType !== "function" ||
				observed.entityId !== step.previousSlug
			) {
				const seen =
					observed === undefined
						? "no registration"
						: `${observed.entityType} ${JSON.stringify(observed.entityId)}`;
				throw new PlatformError(
					ErrorCode.Conflict,
					`Cannot retarget ${JSON.stringify(step.domain)}: planned owner was function ${JSON.stringify(step.previousSlug)}; observed ${seen}. DELETE was not attempted.`,
				);
			}
			await methods.deleteBranchCustomDomain(
				ctx.remoteProjectId,
				step.branchId,
				step.domain,
			);
			let snapshot: NeonCustomDomainSnapshot;
			try {
				snapshot = await methods.registerBranchCustomDomain(
					ctx.remoteProjectId,
					step.branchId,
					{ domain: step.domain, functionSlug: step.functionSlug },
				);
			} catch (err) {
				const rewritten = rewriteCustomDomainConflict(err, step.domain);
				const message =
					rewritten instanceof PlatformError
						? rewritten.message
						: rewritten instanceof Error
							? rewritten.message
							: String(rewritten);
				throw new PlatformError(
					rewritten instanceof PlatformError
						? rewritten.code
						: ErrorCode.ServerError,
					`Deleted the previous registration of ${JSON.stringify(step.domain)} (function ${JSON.stringify(step.previousSlug)}) but failed to register it on ${JSON.stringify(step.functionSlug)}. Inspect current ownership with \`neon function domains list\` before recovering. ${message}`,
					{
						cause: rewritten instanceof Error ? rewritten : err,
						details:
							rewritten instanceof PlatformError
								? { ...rewritten.details }
								: {},
					},
				);
			}
			return {
				kind: "service",
				action: "update",
				identifier: `domain:${step.domain}`,
				details: {
					domain: snapshot.domain,
					slug: step.functionSlug,
					previousSlug: step.previousSlug,
					cnameTarget: snapshot.cnameTarget,
				},
			};
		}
	}
}

function hasSearchPolicy(resolved: ResolvedBranchConfig): boolean {
	return (
		resolved.searchPolicy !== undefined &&
		resolved.searchPolicy !== "omitted"
	);
}

function requireExtensionApi(api: NeonApi): {
	listDatabaseExtensions: NonNullable<NeonApi["listDatabaseExtensions"]>;
	createDatabaseExtensions: NonNullable<NeonApi["createDatabaseExtensions"]>;
	dropDatabaseExtensions: NonNullable<NeonApi["dropDatabaseExtensions"]>;
} {
	const list = api.listDatabaseExtensions;
	const create = api.createDatabaseExtensions;
	const drop = api.dropDatabaseExtensions;
	if (!list || !create || !drop) {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"This NeonApi adapter does not implement Postgres extensions. Implement listDatabaseExtensions, createDatabaseExtensions, and dropDatabaseExtensions, or remove search from neon.ts.",
		);
	}
	return {
		listDatabaseExtensions: list.bind(api),
		createDatabaseExtensions: create.bind(api),
		dropDatabaseExtensions: drop.bind(api),
	};
}

export function assertDeployableAuth(auth: Config["auth"]) {
	assertAuthCredentials(auth);
	// A local development webhook can be imported but Neon delivers only to public HTTPS hosts.
	if (typeof auth !== "object" || !auth.webhooks) return;
	const url = URL.canParse(auth.webhooks.url)
		? new URL(auth.webhooks.url)
		: undefined;
	const host = url?.hostname.replace(/\.$/, "") ?? "";
	if (
		url?.protocol !== "https:" ||
		!host.includes(".") ||
		host.endsWith(".localhost") ||
		isIP(host) ||
		host.startsWith("[")
	) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			"auth.webhooks.url must use HTTPS and a public hostname for deployment.",
		);
	}
}

function assertBetterAuth(provider: string | undefined, branch: string) {
	if (provider !== "better_auth") {
		throw new PlatformError(
			ErrorCode.Conflict,
			`Neon Auth settings require the "better_auth" provider. Branch ${branch} uses "${provider ?? "unknown"}". Use \`auth: true\` to leave its settings unchanged.`,
		);
	}
}

export function requireAuthApi(api: NeonApi) {
	const get = api.getNeonAuthSettings;
	const update = api.updateNeonAuthSettings;
	if (!get || !update)
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"This NeonApi adapter must implement getNeonAuthSettings and updateNeonAuthSettings to configure Auth. Use `auth: true` to enable Auth without settings.",
		);
	return { get: get.bind(api), update: update.bind(api) };
}

function hasRealtimePolicy(resolved: ResolvedBranchConfig): boolean {
	return (
		resolved.realtimePolicy !== undefined &&
		resolved.realtimePolicy !== "omitted"
	);
}

function requireRealtimeApi(api: NeonApi): {
	getProjectBranchRealtime: NonNullable<NeonApi["getProjectBranchRealtime"]>;
	enableProjectBranchRealtime: NonNullable<
		NeonApi["enableProjectBranchRealtime"]
	>;
	disableProjectBranchRealtime: NonNullable<
		NeonApi["disableProjectBranchRealtime"]
	>;
} {
	const get = api.getProjectBranchRealtime;
	const enable = api.enableProjectBranchRealtime;
	const disable = api.disableProjectBranchRealtime;
	if (!get || !enable || !disable) {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"This NeonApi adapter does not implement Realtime. Implement getProjectBranchRealtime, enableProjectBranchRealtime, and disableProjectBranchRealtime, or remove preview.realtime from neon.ts.",
		);
	}
	return {
		getProjectBranchRealtime: get.bind(api),
		enableProjectBranchRealtime: enable.bind(api),
		disableProjectBranchRealtime: disable.bind(api),
	};
}

function skippedFunctions(applied: AppliedChange[]): string[] {
	return applied.flatMap((change) => {
		const slug = functionSlugFromIdentifier(change.identifier);
		return change.action === "noop" && slug !== undefined ? [slug] : [];
	});
}

function assertUnchanged(
	slugs: string[],
	before: Map<string, NeonFunctionSnapshot>,
	latest: NeonFunctionSnapshot[],
): void {
	for (const slug of slugs) {
		const previous = before.get(slug);
		const current = latest.find((fn) => fn.slug === slug);
		const running = previous && completedDeployment(previous);
		if (
			!current ||
			!running ||
			current.id !== previous.id ||
			current.name !== previous.name ||
			!isSameDeployment(completedDeployment(current), running)
		) {
			throw new PlatformError(
				ErrorCode.Conflict,
				`Function "${slug}" ${current ? "changed" : "was deleted"} during apply. Review the plan before applying again.`,
			);
		}
	}
}

async function finalizeFunctions(args: {
	api: NeonApi;
	projectId: string;
	branchId: string;
	applied: AppliedChange[];
	functions: Map<string, NeonFunctionSnapshot>;
	dryRun: boolean;
}): Promise<void> {
	const { api, projectId, branchId, applied, functions, dryRun } = args;
	const changes = applied.flatMap((change) => {
		if (change.kind !== "service") return [];
		const slug = functionSlugFromIdentifier(change.identifier);
		return slug === undefined ? [] : [{ slug, change }];
	});
	const skipped = skippedFunctions(applied);
	let latest = functions;
	// Builds can outlive the snapshot used for cache hits. Share the final
	// read with new functions that need their invocation URLs.
	if (
		!dryRun &&
		(skipped.length || changes.some(({ slug }) => !functions.has(slug)))
	) {
		let listed: NeonFunctionSnapshot[] = [];
		try {
			listed = await api.listBranchFunctions(projectId, branchId);
			latest = new Map(listed.map((fn) => [fn.slug, fn]));
		} catch (error) {
			// Only URL discovery is best-effort.
			if (skipped.length) throw error;
		}
		assertUnchanged(skipped, functions, listed);
	}

	for (const { slug, change } of changes) {
		const invocationUrl = latest.get(slug)?.invocationUrl;
		if (invocationUrl === undefined) continue;
		change.details = { ...change.details, invocationUrl };
	}
}

/** Pull the function slug out of a `function:<slug>` applied-change identifier. */
function functionSlugFromIdentifier(identifier: string): string | undefined {
	const prefix = "function:";
	return identifier.startsWith(prefix)
		? identifier.slice(prefix.length)
		: undefined;
}

type DeploymentOutcome =
	| { kind: "completed" }
	| { kind: "failed"; error?: string }
	| { kind: "superseded"; currentId: number }
	| {
			kind: "timeout";
			timeoutMs: number;
			lastSeen?: NeonFunctionDeploymentSnapshot;
	  };

async function pollFunctionDeployment(args: {
	api: NeonApi;
	get: NonNullable<NeonApi["getBranchFunction"]>;
	projectId: string;
	branchId: string;
	slug: string;
	deploymentId: number;
}): Promise<DeploymentOutcome> {
	const intervalMs =
		Number(process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS) || 2000;
	const timeoutMs =
		Number(process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS) || 600_000;
	const deadline = Date.now() + timeoutMs;
	const sleep = () =>
		new Promise((resolve) => setTimeout(resolve, intervalMs));
	for (;;) {
		let fn: NeonFunctionSnapshot;
		try {
			fn = await args.get.call(
				args.api,
				args.projectId,
				args.branchId,
				args.slug,
			);
		} catch (err) {
			// The deployment was already accepted, so a transient read failure says nothing about it.
			if (!isTransientReadError(err) || Date.now() >= deadline) throw err;
			await sleep();
			continue;
		}
		const dep = fn.currentDeployment;
		// GET can still report the previous deployment after this apply's POST returns.
		if (dep !== undefined && dep.id > args.deploymentId) {
			return { kind: "superseded", currentId: dep.id };
		}
		if (dep !== undefined && dep.id === args.deploymentId) {
			if (dep.status === "completed") return { kind: "completed" };
			if (dep.status === "failed") {
				return dep.error === undefined
					? { kind: "failed" }
					: { kind: "failed", error: dep.error };
			}
		}
		if (Date.now() >= deadline) {
			return dep === undefined
				? { kind: "timeout", timeoutMs }
				: { kind: "timeout", timeoutMs, lastSeen: dep };
		}
		await sleep();
	}
}

function isTransientReadError(err: unknown): boolean {
	if (!isPlatformError(err)) return false;
	if (
		err.code === ErrorCode.NetworkError ||
		err.code === ErrorCode.RateLimited
	) {
		return true;
	}
	const status = err.details.status;
	return (
		err.code === ErrorCode.ServerError &&
		typeof status === "number" &&
		status >= 500
	);
}

async function waitForCompletedFunctionDeployment(args: {
	api: NeonApi;
	projectId: string;
	branchId: string;
	slug: string;
	deploymentId: number;
}): Promise<void> {
	const get = args.api.getBranchFunction;
	if (!get) {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			`Cannot retarget a custom domain onto ${JSON.stringify(args.slug)}: this NeonApi adapter does not implement getBranchFunction, so apply cannot confirm the function finished deploying.`,
		);
	}
	const outcome = await pollFunctionDeployment({ ...args, get });
	switch (outcome.kind) {
		case "completed":
			return;
		case "superseded":
			throw new PlatformError(
				ErrorCode.ServerError,
				`Cannot retarget a custom domain onto ${JSON.stringify(args.slug)}: current deployment is ${outcome.currentId}, this apply submitted ${args.deploymentId}; left the previous custom-domain registration in place.`,
			);
		case "failed":
			throw new PlatformError(
				ErrorCode.ServerError,
				`Deployment of function ${JSON.stringify(args.slug)} failed${outcome.error === undefined ? "" : ` (${outcome.error})`}; left the previous custom-domain registration in place.`,
			);
		case "timeout":
			throw new PlatformError(
				ErrorCode.ServerError,
				`Timed out waiting for function ${JSON.stringify(args.slug)} to finish deploying; left the previous custom-domain registration in place.`,
			);
	}
}

/**
 * Waits for every deployment this apply submitted to finish building: until then the
 * invocation URL of a new function answers 404, and a failed build would otherwise be
 * reported as applied.
 */
async function waitForFunctionBuilds(
	ctx: ApplyContext,
	branchId: string,
	onWait: PushConfigOptions["onWaitForFunctionBuilds"],
): Promise<void> {
	if (ctx.deploymentIdBySlug.size === 0) return;
	const get = ctx.api.getBranchFunction;
	if (!get) {
		ctx.warnings.push(
			`Did not wait for ${[...ctx.deploymentIdBySlug.keys()].map((slug) => JSON.stringify(slug)).join(", ")} to finish building: this NeonApi adapter does not implement getBranchFunction.`,
		);
		return;
	}
	const deployments = [...ctx.deploymentIdBySlug];
	onWait?.(deployments.map(([slug]) => slug));
	// allSettled: one unreadable status must neither hide the other outcomes nor leave
	// their polls running after apply has already thrown.
	const settled = await Promise.allSettled(
		deployments.map(([slug, deploymentId]) =>
			pollFunctionDeployment({
				api: ctx.api,
				get,
				projectId: ctx.remoteProjectId,
				branchId,
				slug,
				deploymentId,
			}),
		),
	);
	const unfinished = settled.flatMap(
		(result, index): UnfinishedDeployment[] => {
			const [slug, deploymentId] = deployments[index];
			if (result.status === "rejected") {
				const error =
					result.reason instanceof Error
						? result.reason.message
						: String(result.reason);
				return [
					{
						slug,
						deploymentId,
						outcome: { kind: "unreadable", error },
					},
				];
			}
			return result.value.kind === "completed"
				? []
				: [{ slug, deploymentId, outcome: result.value }];
		},
	);
	if (unfinished.length === 0) return;
	const firstReadError = settled.find(
		(result) => result.status === "rejected",
	);
	throw new PlatformError(
		ErrorCode.ServerError,
		[
			"These function deployments were not confirmed complete; every other plan step was applied:",
			...unfinished.map(
				({ slug, deploymentId, outcome }) =>
					`  • ${JSON.stringify(slug)} deployment ${deploymentId} ${describeUnfinished(outcome)}`,
			),
		].join("\n"),
		{
			...(firstReadError ? { cause: firstReadError.reason } : {}),
			details: {
				deployments: unfinished.map(
					({ slug, deploymentId, outcome }) => ({
						slug,
						deploymentId,
						...outcome,
					}),
				),
			},
		},
	);
}

type UnfinishedOutcome =
	| Exclude<DeploymentOutcome, { kind: "completed" }>
	| { kind: "unreadable"; error: string };

type UnfinishedDeployment = {
	slug: string;
	deploymentId: number;
	outcome: UnfinishedOutcome;
};

function describeUnfinished(outcome: UnfinishedOutcome): string {
	switch (outcome.kind) {
		case "failed":
			return outcome.error === undefined
				? "failed"
				: `failed: ${outcome.error}`;
		case "superseded":
			return `was replaced by deployment ${outcome.currentId} before it finished`;
		case "timeout": {
			const seconds = Math.round(outcome.timeoutMs / 1000);
			const lastSeen = outcome.lastSeen
				? ` (last seen: deployment ${outcome.lastSeen.id} ${outcome.lastSeen.status})`
				: " (no deployment reported yet)";
			return `did not complete within ${seconds}s${lastSeen}`;
		}
		case "unreadable":
			return `has an unknown status: ${outcome.error}`;
	}
}

function requireCustomDomainApi(api: NeonApi): {
	listBranchCustomDomains: NonNullable<NeonApi["listBranchCustomDomains"]>;
	registerBranchCustomDomain: NonNullable<
		NeonApi["registerBranchCustomDomain"]
	>;
	deleteBranchCustomDomain: NonNullable<NeonApi["deleteBranchCustomDomain"]>;
} {
	const list = api.listBranchCustomDomains;
	const register = api.registerBranchCustomDomain;
	const remove = api.deleteBranchCustomDomain;
	if (!list || !register || !remove) {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"This NeonApi adapter does not implement custom domains. Implement listBranchCustomDomains, registerBranchCustomDomain, and deleteBranchCustomDomain, or remove customDomains from neon.ts.",
		);
	}
	return {
		listBranchCustomDomains: list.bind(api),
		registerBranchCustomDomain: register.bind(api),
		deleteBranchCustomDomain: remove.bind(api),
	};
}

function rewriteCustomDomainConflict(err: unknown, domain: string): unknown {
	if (!(err instanceof PlatformError) || err.code !== ErrorCode.Conflict) {
		return err;
	}
	const neonMessage =
		typeof err.details.neonMessage === "string"
			? err.details.neonMessage
			: undefined;
	const requestId =
		typeof err.details.requestId === "string"
			? err.details.requestId
			: undefined;
	const status =
		typeof err.details.status === "number" ? err.details.status : undefined;
	const apiParts = [
		status !== undefined ? `HTTP ${status}` : undefined,
		neonMessage ? `Neon API said: "${neonMessage}"` : undefined,
		requestId ? `request id ${requestId}` : undefined,
	].filter((part): part is string => part !== undefined);
	return new PlatformError(
		ErrorCode.Conflict,
		[
			`Hostname ${JSON.stringify(domain)} is already registered to another resource.`,
			apiParts.length > 0 ? `(${apiParts.join("; ")})` : undefined,
			"Declare it only on the branch that owns it (use the branch closure), or delete it there first with `neon function domains delete`.",
		]
			.filter((part): part is string => part !== undefined)
			.join(" "),
		{ cause: err, details: { ...err.details } },
	);
}

export function rewriteFunctionEnvError(
	err: unknown,
	deploy: { slug: string; branchName: string; configKeys: readonly string[] },
): unknown {
	if (!(err instanceof PlatformError)) return err;
	const slug = JSON.stringify(deploy.slug);
	let fix: string;
	switch (err.details.neonCode) {
		case "secret_reclassified": {
			const [only, ...rest] = deploy.configKeys;
			const variable =
				only !== undefined && rest.length === 0 ? only : undefined;
			fix = `Function ${slug} declares ${variable ?? "a variable"} with type: "config" in neon.ts that is a secret on branch ${deploy.branchName}. A secret becomes config over two deploys: deploy once with ${variable ?? "that variable"} declared as { value: undefined, required: false } without type, which removes the secret, then restore its original declaration with type: "config" and deploy again.`;
			break;
		}
		case "function_config_variables_unavailable":
			fix = `Config variables aren't available for this project yet. Function ${slug} declares ${deploy.configKeys.join(", ")} with type: "config" in neon.ts; remove type: "config" to deploy them as secrets.`;
			break;
		default:
			return err;
	}
	const { status, neonMessage, requestId } = err.details;
	const apiParts = [
		typeof status === "number" ? `HTTP ${status}` : undefined,
		typeof neonMessage === "string"
			? `Neon API said: "${neonMessage}"`
			: undefined,
		typeof requestId === "string" ? `request id ${requestId}` : undefined,
	].filter((part): part is string => part !== undefined);
	return new PlatformError(
		err.code,
		apiParts.length > 0 ? `${fix} (${apiParts.join("; ")})` : fix,
		{ cause: err, details: { ...err.details } },
	);
}

function enrichDeclaredCustomDomains(args: {
	result: PushResult;
	preview: RemotePreviewState | undefined;
	functions: ResolvedFunctionConfig[];
	applied: AppliedChange[];
	warnings: string[];
}): void {
	const declared: Array<{ domain: string; slug: string }> = [];
	for (const fn of args.functions) {
		for (const domain of fn.customDomains ?? []) {
			declared.push({ domain, slug: fn.slug });
		}
	}
	if (declared.length === 0) return;

	const blockedDomains = new Set(
		args.result.conflicts.flatMap((conflict) => {
			if (conflict.field !== "customDomain") return [];
			const match = /^custom domain "([^"]+)"/.exec(conflict.reason);
			return match?.[1] !== undefined ? [match[1]] : [];
		}),
	);

	const cnameByDomain = new Map<string, string>();
	for (const remote of args.preview?.customDomains ?? []) {
		if (blockedDomains.has(remote.domain)) continue;
		cnameByDomain.set(remote.domain, remote.cnameTarget);
	}
	for (const change of args.applied) {
		const domain =
			typeof change.details?.domain === "string"
				? change.details.domain
				: undefined;
		const cnameTarget = change.details?.cnameTarget;
		if (domain !== undefined && typeof cnameTarget === "string") {
			cnameByDomain.set(domain, cnameTarget);
		}
	}

	args.result.customDomains = declared.map(({ domain, slug }) => {
		const entry: { domain: string; slug: string; cnameTarget?: string } = {
			domain,
			slug,
		};
		const cnameTarget = cnameByDomain.get(domain);
		if (cnameTarget !== undefined) entry.cnameTarget = cnameTarget;
		if (cnameTarget === "") {
			args.warnings.push(
				`No CNAME target for ${domain}; this region has no custom-domains front door.`,
			);
		}
		return entry;
	});
}

function triggerChangeDetails(
	functionSlug: string,
	trigger: ResolvedFunctionTrigger,
): Record<string, unknown> {
	if (trigger.type === "schedule") {
		return {
			functionSlug,
			type: trigger.type,
			cron: trigger.cron,
			...(trigger.enabled !== undefined
				? { enabled: trigger.enabled }
				: {}),
		};
	}
	return {
		functionSlug,
		type: trigger.type,
		bucketName: trigger.bucketName,
		...(trigger.prefix !== undefined ? { prefix: trigger.prefix } : {}),
		...(trigger.enabled !== undefined ? { enabled: trigger.enabled } : {}),
	};
}

function createTriggerInput(
	functionSlug: string,
	trigger: ResolvedFunctionTrigger,
): CreateTriggerInput {
	if (trigger.type === "schedule") {
		return {
			type: "schedule",
			name: trigger.name,
			functionSlug,
			cron: trigger.cron,
			functionPath: trigger.functionPath,
			...(trigger.enabled !== undefined
				? { enabled: trigger.enabled }
				: {}),
		};
	}
	return {
		type: "storage_object_created",
		name: trigger.name,
		functionSlug,
		bucketName: trigger.bucketName,
		...(trigger.prefix !== undefined ? { prefix: trigger.prefix } : {}),
		functionPath: trigger.functionPath,
		...(trigger.enabled !== undefined ? { enabled: trigger.enabled } : {}),
	};
}

function updateTriggerInput(
	functionSlug: string,
	trigger: ResolvedFunctionTrigger,
): UpdateTriggerInput {
	if (trigger.type === "schedule") {
		return {
			type: "schedule",
			name: trigger.name,
			functionSlug,
			cron: trigger.cron,
			functionPath: trigger.functionPath,
			...(trigger.enabled !== undefined
				? { enabled: trigger.enabled }
				: {}),
		};
	}
	return {
		type: "storage_object_created",
		name: trigger.name,
		functionSlug,
		bucketName: trigger.bucketName,
		...(trigger.prefix !== undefined ? { prefix: trigger.prefix } : {}),
		functionPath: trigger.functionPath,
		...(trigger.enabled !== undefined ? { enabled: trigger.enabled } : {}),
	};
}
