import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	assertFunctionEnv,
	type BranchTarget,
	createNeonApiFromOptions,
	type DeployEvent,
	defineConfig,
	type FunctionBundle,
	type HookBranch,
	isPlatformError,
	type LoadedConfig,
	missingFunctionEnv,
	packagesToStage,
	previewGaWarningForConfig,
	type ResolvedFunctionConfig,
	resolveConfig,
} from "@neon/config";
import {
	apply,
	bundleAsIs,
	type Config,
	type ConflictReport,
	createBranch as createBranchFromPolicy,
	describeNativeFinding,
	detectSourceRuntime,
	findUndeclaredNativePackages,
	inspect,
	isPartialBranchCreateError,
	type NeonApi,
	PushAbortedError,
	type PushConfirmContext,
	PushConflictError,
	type PushResult,
	plan,
	resolveEsbuildEntry,
	traceNativePackages,
} from "@neon/config-runtime";
import chalk from "chalk";
import type yargs from "yargs";
import { DEFAULT_API_HOST, getApiClient, type NeonApiClient } from "../api.js";
import { defaultDir, functionCacheDir } from "../config.js";
import {
	asRelativeModulePath,
	type ConfigEdit,
	editNeonConfig,
	hasComputedOrigins,
	TYPESCRIPT_EXTENSION,
} from "../config_edit.js";
import { type NeonConfigView, toNeonConfigView } from "../config_format.js";
import {
	declaredNeonServices,
	declaresSearch,
	realtimeOriginsPolicy,
} from "../config_services.js";
import { callsDefineConfig } from "../config_source.js";
import {
	type DataApiTemplateChoice,
	dataApiChoiceFromView,
	FUNCTION_FILENAME,
	FUNCTION_SLUG,
	FUNCTION_TEMPLATE,
	parseConfigInitServices,
	REQUIRED_PACKAGES,
	renderFunctionSource,
	renderNeonConfig,
	renderNeonConfigFromView,
} from "../config_template.js";

import {
	contextBranch,
	ensureDirectoryGitignored,
	neonConfigFilename,
	readContextFile,
} from "../context.js";
import { canPrompt, isCi, isInteractiveTerminal } from "../env.js";
import { loadEnvFileIntoProcess } from "../env_file.js";
import { envServiceKeys } from "../env_services.js";
import { DetailedError } from "../errors.js";
import {
	PromptCancelled,
	type Prompter,
	type PythonAddFlags,
	type PythonFunctionPlan,
	type PythonInspector,
	planPythonFunction,
	terminalPrompter,
} from "../functions/add_python.js";
import {
	pythonFunctionsConfigProblem,
	searchConfigProblem,
} from "../functions/scaffold.js";
import { log } from "../log.js";
import {
	deprecatedServiceMessage,
	NEON_SERVICE_LABELS,
	NEON_SERVICES,
	type NeonService,
	servicesFlagValue,
	servicesOption,
} from "../neon_services.js";
import {
	loadProjectConfig,
	projectConfigPath,
	projectDir,
} from "../project.js";
import type { BranchScopeProps } from "../types.js";
import { announceTargetBranch } from "../utils/branch_notice.js";
import { getCliName } from "../utils/cli_name.js";
import {
	renderAppliedChanges,
	renderBranchSettingConflicts,
	renderCustomDomainFollowup,
} from "../utils/config_diff.js";
import { fillSingleProject, resolveBranchRef } from "../utils/enrichers.js";
import { bundleEntry } from "../utils/esbuild.js";
import {
	deriveFunctionSlug,
	FUNCTION_SLUG_PATTERN,
} from "../utils/function_slug.js";
import { readGitContext } from "../utils/git.js";
import {
	resolveHookEnv,
	runDeployAfterHook,
	runDeployBeforeHook,
} from "../utils/hooks.js";
import {
	type AddOptions,
	formatInstallCommand,
	installArgs,
	missingPackageManagerHint,
	type PackageManager,
	resolvePackageManager,
	runCommandWithDetail,
} from "../utils/package_manager.js";
import { pickServicesInteractively } from "../utils/service_picker.js";
import { writer } from "../writer.js";
import { existingApiClient } from "./auth.js";
import {
	addProps,
	addSharedOptions,
	functionAddBuilder,
	functionAddHandler,
} from "./config_add_options.js";
import { autoPullEnvAfterPin } from "./env.js";

/**
 * The CLI's function bundler. `configPath` is the loaded neon.ts: a Python function's
 * relative `source` is relative to it, as `functions add` writes it and `neon deploy`
 * reads it. neon.ts itself, the effective `--context-file`, the `--env` file and the
 * deployment cache aren't part of the function, so a Python function's copy leaves them out
 * even when they sit in its directory under names the fixed exclusions don't know.
 *
 * Node functions return a file map. The runtime zips it only when it uploads, so a cached
 * comparison never pays for compression. A Python function is already an archive.
 */
const neonctlBundler =
	(options: {
		configPath: string;
		contextFile?: string | undefined;
		envFile?: string | undefined;
		functionCacheDir?: string | undefined;
	}) =>
	async (
		fn: ResolvedFunctionConfig,
		warn: (message: string) => void = (message) => log.warning(message),
	): Promise<FunctionBundle | Uint8Array> => {
		if (fn.runtime === "python314") {
			const [{ pythonBundleOptionsFor }, { packagePythonFunction }] =
				await Promise.all([
					import("@neon/config-runtime"),
					import("../functions/python_bundle.js"),
				]);
			const bundle = pythonBundleOptionsFor(fn);
			return packagePythonFunction({
				...bundle,
				source: resolve(dirname(options.configPath), bundle.source),
				exclude: [
					options.configPath,
					options.contextFile,
					options.envFile,
					options.functionCacheDir,
				]
					.filter(
						(path): path is string =>
							path !== undefined && path !== "",
					)
					.map((path) => resolve(path)),
			});
		}
		return bundleNodeFunction(
			fn,
			options.functionCacheDir
				? { functionCacheDir: options.functionCacheDir }
				: {},
			warn,
		);
	};

// A static esbuild import would make pkg snapshot its native binary.
const bundleNodeFunction = async (
	fn: ResolvedFunctionConfig,
	options: { functionCacheDir?: string } = {},
	warn: (message: string) => void = (message) => log.warning(message),
): Promise<FunctionBundle | Uint8Array> => {
	if (typeof fn.bundler === "function") return fn.bundler(fn);
	if (fn.bundler === "none") return bundleAsIs(fn, options);

	const entry = await resolveEsbuildEntry(fn.source);
	const externalPackages = fn.externalPackages ?? [];
	const { files, metafile, warnings } = await bundleEntry(entry, {
		externalPackages: externalPackages.map((pkg) => pkg.name),
	});
	for (const warning of warnings) warn(warning);

	// Advisory only — the evidence cannot prove the code path is reached, so a package with a
	// working JavaScript fallback must not have its deploy blocked. See native-detect.
	for (const finding of findUndeclaredNativePackages({
		metafile,
		declared: externalPackages.map((pkg) => pkg.name),
		projectDir: dirname(entry),
	})) {
		warn(describeNativeFinding(fn.slug, finding));
	}

	const staged = packagesToStage(externalPackages);
	if (staged.length === 0) return files;

	// Staged packages are installed for the runtime target, traced, and merged in under their
	// `node_modules/...` paths. The tree layout is load-bearing — a `.node` addon finds its
	// sibling shared libraries relative to its own directory.
	const traced = await traceNativePackages({
		slug: fn.slug,
		packages: staged,
		projectDir: dirname(entry),
	});
	for (const warning of traced.warnings) warn(warning);
	return { ...files, ...traced.entries };
};

// Hostnames are user-controlled; matching /updateExisting/i classified
// updateexisting.example.com as overrideable.
const reasonAllowsUpdateExisting = (reason: string): boolean =>
	reason.includes("Pass `updateExisting: true`");

const INSPECT_FIELDS = ["project", "branch", "config"] as const;

export type ConfigProps = BranchScopeProps & {
	configDir?: string;
	/** Explicit path to a neon.ts policy. When omitted, the project's neon.ts (see `projectDir`). */
	config?: string;
	/**
	 * Optional path to a `.env` file loaded into `process.env` **before** the `neon.ts`
	 * policy is evaluated, so function `env` values that read `process.env.X` pick up the
	 * right per-environment values without juggling shells. Existing `process.env` entries
	 * win over the file.
	 */
	env?: string;
	/** Auto-confirm overriding existing remote settings (apply only). */
	updateExisting?: boolean;
	/** Auto-confirm applying to a protected branch (apply only). */
	allowProtected?: boolean;
	/** Both of the above (apply only). */
	yes?: boolean;
	/** Wait for Function builds (apply only). `--no-wait` sets this `false`. */
	wait?: boolean;
	/** `status` only: print just the neon.ts-shaped config JSON to stdout. */
	configJson?: boolean;
	/** `status` only: also read Lakebase Search, which runs SQL on the branch's compute. */
	search?: boolean;
	/**
	 * `status` only: print ONLY the linked branch name from the local `.neon` file
	 * (no network). Prints the branch and exits 0 when one is pinned; exits non-zero
	 * when none is (so a shell prompt can guard on it) — unlike `git branch
	 * --show-current`, which exits 0 when detached. Wins over `--config-json` and
	 * ignores `--output`. See {@link isCurrentBranchProbe} for the offline guard.
	 */
	currentBranch?: boolean;
	/**
	 * After a successful `config apply` / `deploy`, pull the branch's Neon env vars into a
	 * local `.env` (DATABASE_URL, AI Gateway, object storage, …) — the same convenience as
	 * `link` / `checkout`. On by default; `--no-env-pull` sets this `false`.
	 */
	envPull?: boolean;
	/**
	 * Working directory used to resolve `neon.ts` and write the `.env` during the bundled env
	 * pull. Defaults to `process.cwd()`; set by tests to redirect the write to a temp dir.
	 */
	cwd?: string;
	/** Injected NeonApi adapter (tests). Production omits it so the real adapter is built from credentials. */
	runtimeApi?: NeonApi;
	/** Global `--color` flag (default true); `--no-color` sets it false to force plain output. */
	color?: boolean;
};

export const envFlag = {
	env: {
		describe:
			"Path to a .env file to load into the environment before evaluating neon.ts " +
			"so Function env values resolve from it. Existing env vars are not overridden. " +
			'Required Function env (declared required: true, or required: "default-branch" when deploying the default branch) and values that read process.env must be set in this file or the environment.',
		type: "string",
	},
} as const;

/** Apply-only flags, exported so `deploy` can reuse the exact same surface. */
export const applyFlags = {
	"update-existing": {
		describe:
			"Override branch settings without asking and resend declared Auth secrets that Neon masks",
		type: "boolean",
		default: false,
	},
	"allow-protected": {
		describe: "Apply to a branch marked protected on Neon without asking",
		type: "boolean",
		default: false,
	},
	yes: {
		alias: "y",
		describe:
			"Approve overrides and protected branch changes without forcing a resend of masked Auth secrets",
		type: "boolean",
		default: false,
	},
	wait: {
		describe:
			"Wait for Function builds to finish. Use --no-wait to return once each deployment is accepted",
		type: "boolean",
		default: true,
	},
} as const;

/**
 * `--env-pull` for `config apply` / `deploy` (shared so both expose the identical surface).
 * After a successful apply, the branch's Neon env vars are written to a local `.env` — the
 * same bundled convenience as `link` / `checkout`. On by default; `--no-env-pull` opts out.
 */
export const envPullFlag = {
	"env-pull": {
		describe:
			"Pull the branch's Neon env vars (DATABASE_URL, …) into a local .env (or each " +
			"envFiles entry in neon.ts) after a successful apply. On by default; use " +
			"--no-env-pull to skip (e.g. when injecting env at runtime with `neon-env run` / " +
			"`neon dev`).",
		type: "boolean",
		default: true,
	},
} as const;

// ── `config init` ─────────────────────────────────────────────────────────────

/** package.json fields a dependency can be declared in. */
const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
] as const;

// npm's make-fetch-happen retries network errors while waiting for response
// headers, but pacote does not retry a socket drop mid-tarball stream (e.g.
// read ECONNRESET). Retry once on these transient codes before failing.
const TRANSIENT_INSTALL_NETWORK_ERRORS = new Set([
	"ECONNRESET",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ERR_SOCKET_TIMEOUT",
]);

const TRANSIENT_INSTALL_RETRY_DELAY_MS = 1_000;

// npm re-checks the whole tree on every add, so retrying without --force fails again.
const isNpmPeerConflict = (pm: PackageManager, detail: string): boolean =>
	pm === "npm" && detail === "ERESOLVE";

const PEER_CONFLICT_HINT =
	"npm stops on a peer dependency conflict in this project's dependency tree. --force accepts the conflict, which npm reports as a warning, and installs the Neon packages along with any peer dependencies the tree is missing.";

const installFailureHint = (
	pm: PackageManager,
	detail: string,
): string | undefined =>
	isNpmPeerConflict(pm, detail)
		? PEER_CONFLICT_HINT
		: missingPackageManagerHint(pm);

export class ConfigInstallFailed extends DetailedError {
	/** The retry to run by hand. */
	readonly command: string;
	readonly hint: string | undefined;

	constructor(command: string, pm: PackageManager, detail: string) {
		super(
			`Could not install the Neon dependencies with ${pm} (${detail}).`,
			detail,
		);
		this.name = "ConfigInstallFailed";
		this.command = command;
		this.hint = installFailureHint(pm, detail);
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/**
 * Every package the project's package.json declares, in any dependency field. A missing or
 * malformed package.json declares none.
 */
const declaredDependencies = (cwd: string): Set<string> => {
	const declared = new Set<string>();
	const pkgPath = join(cwd, "package.json");
	if (existsSync(pkgPath)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
		} catch {
			parsed = undefined;
		}
		if (isRecord(parsed)) {
			for (const field of DEPENDENCY_FIELDS) {
				const deps = parsed[field];
				if (isRecord(deps)) {
					for (const name of Object.keys(deps)) declared.add(name);
				}
			}
		}
	}
	return declared;
};

/** The {@link REQUIRED_PACKAGES} not already declared in the project's package.json. */
export const missingDependencies = (cwd: string): string[] => {
	const declared = declaredDependencies(cwd);
	return REQUIRED_PACKAGES.filter((pkg) => !declared.has(pkg));
};

/**
 * `@neon/neon-js` re-exports `@neon/auth`; the `@neondatabase/*` names are their predecessors.
 * `@neon/oauth` apps mount `app/api/auth/[...oauth]`, and adding a `[...path]` route beside it
 * fails the Next.js build.
 */
const NEON_AUTH_SDK_PACKAGES = [
	"@neon/auth",
	"@neon/neon-js",
	"@neon/oauth",
	"@neondatabase/auth",
	"@neondatabase/neon-js",
];

/**
 * Provisioning Auth and pulling NEON_AUTH_BASE_URL leaves `/api/auth/*` unmounted until the
 * app does this.
 */
const authWiringSteps = (dir: string): string[] | undefined => {
	const declared = declaredDependencies(dir);
	if (
		!declared.has("next") ||
		NEON_AUTH_SDK_PACKAGES.some((pkg) => declared.has(pkg))
	) {
		return undefined;
	}
	const srcDir = existsSync(join(dir, "src", "app")) ? "src/" : "";
	const install = installCommandFrom(dir, resolvePackageManager(dir), [
		"@neon/auth",
	]);
	return [
		`1. Install the SDK (needs Next.js 16 or later): ${install}`,
		"2. Add NEON_AUTH_COOKIE_SECRET (32+ characters: openssl rand -base64 32) to the env file next to NEON_AUTH_BASE_URL.",
		`3. ${srcDir}lib/auth/server.ts: import { createNeonAuth } from "@neon/auth/next/server"; export const auth = createNeonAuth({ baseUrl: process.env.NEON_AUTH_BASE_URL!, cookies: { secret: process.env.NEON_AUTH_COOKIE_SECRET! } });`,
		`4. ${srcDir}app/api/auth/[...path]/route.ts: import { auth } from "@/lib/auth/server"; export const { GET, POST, PUT, PATCH, DELETE } = auth.handler();`,
		"5. Check that GET /api/auth/get-session returns JSON, not a 404 page.",
		"Guide: https://neon.com/docs/auth/quick-start/nextjs-api-only.md",
	];
};

export type ConfigInitProps = {
	/** Directory to scaffold into / resolve package.json from. Defaults to the project directory. */
	cwd?: string;
	/** The effective `--context-file`; its directory is the default for {@link ConfigInitProps.cwd}. */
	contextFile?: string;
	/**
	 * Install the missing config packages. On by default; `--no-install` just
	 * prints the command to run by hand.
	 */
	install?: boolean;
	/** Injected command runner (tests). Defaults to the real spawn-based runner. */
	run?: typeof runCommandWithDetail;
	/**
	 * Package manager to install with. When omitted, {@link resolvePackageManager}
	 * chooses from the project lockfile, invocation, PATH, then npm.
	 */
	packageManager?: PackageManager;
	/**
	 * Fail instead of warning when dependency installation fails. `neon init`
	 * sets this so a failed install cannot print a successful setup.
	 */
	requireInstall?: boolean;
	/** Nested callers print their own progress and next steps. */
	silent?: boolean;
	/**
	 * Raw `--services` values, repeated and/or comma-separated, as
	 * {@link parseConfigInitServices} reads them. When omitted,
	 * {@link resolveServices} picks interactively on a TTY and falls back to the starter
	 * policy otherwise.
	 */
	services?: readonly string[];
	/** Injected service picker (tests). Wins over the TTY check; production omits it. */
	pickServices?: () => Promise<NeonService[]>;
	/**
	 * `--from-branch`: seed the policy from a branch's live Neon state instead of asking.
	 * {@link isConfigInit} stops skipping auth and project resolution when it is set.
	 */
	fromBranch?: boolean;
	/**
	 * The profile and config directory the Data API read takes its stored credential from,
	 * as the global `--profile` and `--config-dir` options set them.
	 */
	profile?: string;
	configDir?: string;
	/** The OAuth issuer and client a stored session refreshes against, as the global options set them. */
	oauthHost?: string;
	clientId?: string;
	/**
	 * Branch scoping for `--from-branch`, supplied by the `config` command's `--project-id` /
	 * `--branch` options, the `.neon` context middleware, and the global auth middleware. All
	 * optional because every other path in this command runs with none of it.
	 */
	apiClient?: NeonApiClient;
	apiKey?: string;
	apiHost?: string;
	projectId?: string;
	branch?: string;
	/** Injected NeonApi adapter (tests). Production omits it so it's built from credentials. */
	runtimeApi?: NeonApi;
};

/**
 * Which services the scaffolded policy declares. `--services` always wins so a script or an
 * agent gets the same result without a TTY; an injected picker is next (tests); the real
 * picker only runs on an interactive terminal outside CI. Everything else scaffolds the
 * starter policy, which is what `config init` has always written.
 */
const resolveServices = async (
	props: ConfigInitProps,
): Promise<NeonService[]> => {
	if (props.services !== undefined) {
		return parseConfigInitServices(props.services, (used, canonical) =>
			log.warning(deprecatedServiceMessage(used, canonical)),
		);
	}
	if (props.pickServices) {
		return props.pickServices();
	}
	if (!isInteractiveTerminal()) {
		return [];
	}
	return pickServicesInteractively();
};

/**
 * Write the hello-world handler the scaffolded `functions` entry points at. An
 * existing `hello.ts` is left alone: the declared function keeps pointing at it, which is the
 * better outcome than overwriting a file the user wrote.
 */
const scaffoldFunction = (cwd: string): void => {
	const path = join(cwd, FUNCTION_FILENAME);
	if (existsSync(path)) {
		log.info(
			"Found an existing %s — leaving it untouched; the %s function points at it.",
			FUNCTION_FILENAME,
			FUNCTION_SLUG,
		);
		return;
	}
	writeFileSync(path, FUNCTION_TEMPLATE);
	log.info(
		"Created %s — the source of the %s function.",
		FUNCTION_FILENAME,
		FUNCTION_SLUG,
	);
};

/** Wraps `api` so a caller can tell a failed Lakebase Search read from the API reads around it. */
const watchSearchRead = (
	api: NeonApi,
): { api: NeonApi; failedSearchRead: (error: unknown) => boolean } => {
	const failures = new WeakSet<object>();
	const watched = new Proxy(api, {
		get(target, prop) {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			if (prop !== "listDatabaseExtensions") return value.bind(target);
			return async (...args: unknown[]) => {
				try {
					return await value.apply(target, args);
				} catch (error) {
					if (typeof error === "object" && error !== null)
						failures.add(error);
					throw error;
				}
			};
		},
	});
	return {
		api: watched,
		failedSearchRead: (error) =>
			typeof error === "object" && error !== null && failures.has(error),
	};
};

/**
 * Read a branch's live state and render it as a `neon.ts`. The read goes through the same
 * {@link liveConfigView} as `config status`, so a seeded policy declares what
 * `config status --search --config-json` reports — including what it cannot report (see
 * {@link renderNeonConfigFromView}).
 */
const seedFromBranch = async (
	props: ConfigInitProps,
	cwd: string,
): Promise<{ source: string; seeded: boolean; branchName: string }> => {
	const { apiClient, projectId } = props;
	if (!apiClient || !projectId) {
		throw new Error(
			"--from-branch needs a project. Pass --project-id, set NEON_PROJECT_ID, or run `neon link` to pin one in .neon.",
		);
	}

	const ref = await resolveBranchRef({
		apiClient,
		projectId,
		...(props.branch !== undefined ? { branch: props.branch } : {}),
	});
	if (ref.usedDefault) {
		log.info(
			"No branch pinned or passed — seeding from the project's default branch %s.",
			ref.branchName,
		);
	}

	const { api, failedSearchRead } = watchSearchRead(
		props.runtimeApi ??
			createNeonApiFromOptions("pullConfig", {
				...(props.apiKey ? { apiKey: props.apiKey } : {}),
				...(props.apiHost ? { apiHost: props.apiHost } : {}),
			}),
	);
	const read = (search: boolean) =>
		liveConfigView({
			projectId,
			branchId: ref.branchId,
			search,
			runtimeApi: api,
		});
	// The Search read is SQL, which IP Allow, a compute quota, or a slow wake can refuse
	// while the API reads succeed. The rest of the branch still seeds.
	const { live, view } = await read(true).catch((error: unknown) => {
		if (!failedSearchRead(error)) throw error;
		log.warning(
			"Could not check Lakebase Search on %s (%s), so neon.ts leaves `search` out. Run `%s config add search` if the branch uses it.",
			ref.branchName,
			error instanceof Error ? error.message : String(error),
			getCliName(),
		);
		return read(false);
	});
	const problem = view.search ? searchConfigProblem(cwd) : undefined;
	if (problem) {
		log.warning(
			"%s has Lakebase Search, but neon.ts leaves `search` out. %s Then run `%s config add search`.",
			live.branch.name,
			problem,
			getCliName(),
		);
	}
	const { search: _search, ...withoutSearch } = view;
	const rendered = renderNeonConfigFromView(
		problem ? withoutSearch : view,
		live.branch.name,
	);
	return { ...rendered, branchName: live.branch.name };
};

/**
 * Which `dataApi` entry to scaffold for `data-api`. A linked branch whose Data API already
 * verifies an external IdP gets the external form, so the policy does not go on to enable
 * Neon Auth over it on the first `neon deploy`. The read goes through {@link liveConfigView},
 * the same path as `--from-branch`, so both agree on what the branch has.
 *
 * Anything short of a clear answer — no project to read, no credentials, a failed read, no
 * Data API on the branch — falls back to today's Neon Auth scaffold. The read must never make
 * `init` fail: a user without the Data API loses nothing, and one with it is told how to fix
 * the file by hand.
 */
const resolveInitDataApiChoice = async (
	props: ConfigInitProps,
): Promise<DataApiTemplateChoice> => {
	const { projectId } = props;
	if (!projectId) return { kind: "neon" };
	try {
		// The auth middleware supplies the client for `--from-branch`. The plain scaffold skips
		// that middleware, so it reads with whatever credential is already on hand and never logs in.
		const access = props.apiClient
			? { apiClient: props.apiClient, apiKey: props.apiKey }
			: await existingApiClient({
					configDir: props.configDir ?? defaultDir,
					apiHost: props.apiHost ?? DEFAULT_API_HOST,
					...(props.profile !== undefined
						? { profile: props.profile }
						: {}),
					...(props.oauthHost !== undefined
						? { oauthHost: props.oauthHost }
						: {}),
					...(props.clientId !== undefined
						? { clientId: props.clientId }
						: {}),
				});
		if (access === null) {
			log.warning(
				'Not signed in, so the Data API on the linked branch could not be read; declaring it with Neon Auth. If it verifies an external identity provider, set dataApi.authProvider to "external" in neon.ts before deploying.',
			);
			return { kind: "neon" };
		}
		const ref = await resolveBranchRef({
			apiClient: access.apiClient,
			projectId,
			...(props.branch !== undefined ? { branch: props.branch } : {}),
		});
		const { view } = await liveConfigView({
			projectId,
			branchId: ref.branchId,
			search: false,
			...(access.apiKey ? { apiKey: access.apiKey } : {}),
			...(props.apiHost ? { apiHost: props.apiHost } : {}),
			...(props.runtimeApi ? { runtimeApi: props.runtimeApi } : {}),
		});
		return view.dataApi === undefined
			? { kind: "neon" }
			: dataApiChoiceFromView(view.dataApi);
	} catch (error) {
		log.warning(
			'Couldn\'t read the Data API on the linked branch (%s); declaring it with Neon Auth. If it verifies an external identity provider, set dataApi.authProvider to "external" in neon.ts before deploying.',
			error instanceof Error ? error.message : String(error),
		);
		return { kind: "neon" };
	}
};

const assertProjectConfigHasSearch = (projectRoot: string): void => {
	const problem = searchConfigProblem(projectRoot);
	if (problem) throw new Error(problem);
};

/** The install command to print, prefixed with a `cd` when the project is not the cwd. */
export const installCommandFrom = (
	dir: string,
	pm: PackageManager,
	missing: readonly string[],
	options?: AddOptions,
): string => {
	const command = formatInstallCommand(pm, [...missing], {
		...options,
		dir,
	});
	return commandFrom(dir, command);
};

/** A command to print, prefixed with a `cd` when it has to run in another directory. */
export const commandFrom = (dir: string, command: string): string => {
	const rel = relative(process.cwd(), dir);
	if (rel === "") return command;
	const target = rel.length <= dir.length ? rel : dir;
	return `cd ${shellQuote(target)} && ${command}`;
};

/** Install the config packages the project is missing, or say how to. False when it still lacks them. */
export const ensureConfigPackages = async (
	cwd: string,
	props: Pick<
		ConfigInitProps,
		"install" | "run" | "packageManager" | "requireInstall" | "silent"
	>,
): Promise<boolean> => {
	const run = props.run ?? runCommandWithDetail;
	const missing = missingDependencies(cwd);
	if (missing.length === 0) {
		if (!props.silent) {
			log.info(
				"%s are already installed.",
				REQUIRED_PACKAGES.join(" and "),
			);
		}
		return true;
	}

	const pm = props.packageManager ?? resolvePackageManager(cwd);
	const args = installArgs(pm, missing, { dir: cwd });
	const installHint = installCommandFrom(cwd, pm, missing);
	if (props.install === false) {
		if (!props.silent) {
			log.info(
				"Install the Neon config packages to use neon.ts: %s",
				installHint,
			);
		}
		return false;
	}

	// Without a manifest in cwd, package managers install into the nearest
	// ancestor's package.json instead of next to neon.ts.
	const pkgPath = join(cwd, "package.json");
	if (!existsSync(pkgPath)) {
		writeFileSync(pkgPath, "{}\n");
		if (!props.silent) {
			log.info("Created package.json.");
		}
	}
	ensureDirectoryGitignored(join(cwd, "node_modules"));
	if (!props.silent) {
		log.info("Installing %s with %s…", missing.join(", "), pm);
	}
	let result = await run(pm, args, cwd);
	if (!result.ok && TRANSIENT_INSTALL_NETWORK_ERRORS.has(result.detail)) {
		if (!props.silent) {
			log.warning(
				"Install with %s hit a transient network error (%s); retrying once…",
				pm,
				result.detail,
			);
		}
		await new Promise((resolve) =>
			setTimeout(resolve, TRANSIENT_INSTALL_RETRY_DELAY_MS),
		);
		result = await run(pm, args, cwd);
	}
	if (!result.ok) {
		const peerConflict = isNpmPeerConflict(pm, result.detail);
		const retry = installCommandFrom(cwd, pm, missing, {
			acceptPeerConflicts: peerConflict,
		});
		if (props.requireInstall) {
			throw new ConfigInstallFailed(retry, pm, result.detail);
		}
		const hint = installFailureHint(pm, result.detail);
		log.warning(
			"Could not install the config packages automatically with %s (%s).%s Run by hand: %s",
			pm,
			result.detail,
			hint ? ` ${hint}` : "",
			retry,
		);
	}
	return result.ok;
};

/**
 * Scaffold a `neon.ts` policy and make sure the Neon config packages are
 * installed, so a project can go straight to `neon config plan` / `apply`.
 * Local-only unless `--from-branch` is set (see {@link isConfigInit}).
 */
export const initCmd = async (props: ConfigInitProps): Promise<void> => {
	const cwd =
		props.cwd ??
		projectDir(props.contextFile ? { contextFile: props.contextFile } : {});

	// 1. Scaffold neon.ts unless the project already has a Neon config file. Resolving the
	// services (which may prompt) happens only when there is something to write — asking
	// which services to declare and then declaring nothing would be a lie.
	const existing = neonConfigFilename(cwd);
	if (existing) {
		if (!props.silent) {
			log.info("Found an existing %s — leaving it untouched.", existing);
			if (props.services !== undefined) {
				log.warning(
					"--services was ignored. To declare services in the existing %s, use `%s config add`.",
					existing,
					getCliName(),
				);
			}
		}
	} else if (props.fromBranch) {
		const { source, seeded, branchName } = await seedFromBranch(props, cwd);
		writeFileSync(join(cwd, "neon.ts"), source);
		if (!props.silent) {
			if (seeded) {
				log.info(
					"Created neon.ts from the live state of %s.",
					branchName,
				);
			} else {
				log.info(
					"%s declares no services and no branch settings — created neon.ts with the starter policy instead.",
					branchName,
				);
			}
		}
	} else {
		const services = await resolveServices(props);
		if (services.includes("search")) assertProjectConfigHasSearch(cwd);
		const dataApi = services.includes("data-api")
			? await resolveInitDataApiChoice(props)
			: undefined;
		writeFileSync(
			join(cwd, "neon.ts"),
			renderNeonConfig(services, dataApi ? { dataApi } : {}),
		);
		if (!props.silent) {
			if (services.length === 0) {
				log.info("Created neon.ts with a starter policy.");
			} else {
				const declared = services.map((service) =>
					service === "realtime" ? "Realtime" : service,
				);
				log.info("Created neon.ts declaring %s.", declared.join(", "));
			}
		}
		if (dataApi?.kind === "external") {
			log.info(
				'The branch\'s Data API verifies an external identity provider%s, so neon.ts declares it with authProvider "external" and does not enable Neon Auth.',
				dataApi.providerName ? ` (${dataApi.providerName})` : "",
			);
		}
		if (services.includes("functions")) {
			scaffoldFunction(cwd);
		}
	}

	await ensureConfigPackages(cwd, props);

	if (!props.silent) {
		log.info(
			"Next: edit neon.ts, then run `neon config plan` to preview and `neon config apply`.",
		);
	}
};

// ── `config add` ──────────────────────────────────────────────────────────────

export type ConfigAddTarget =
	| {
			kind: "service";
			service: "auth" | "data-api" | "search" | "ai-gateway";
	  }
	| {
			kind: "realtime";
			allowedOrigins?: readonly string[];
	  }
	| {
			kind: "function";
			slug: string;
			name?: string;
			/** A handler file, or a source directory (a Node one, or a Python uv project). */
			source?: string;
			/** For a directory source: skips the runtime question. */
			runtime?: "nodejs24" | "python314";
			/** For a Python function: answers its questions without a prompt. */
			python?: PythonAddFlags;
	  }
	| { kind: "bucket"; name: string; access?: "private" | "public_read" };

export type ConfigAddProps = {
	target: ConfigAddTarget;
	/** Resolves the project (see `projectDir`) whose neon.ts is edited or created. Defaults to cwd. */
	cwd?: string;
	/** The effective `--context-file`; its directory is the project directory. */
	contextFile?: string;
	/** Edit this file instead of the project's neon.ts. */
	config?: string;
	/** Only used when `config add` has to create neon.ts; see {@link ConfigInitProps}. */
	install?:
		| boolean
		| ((
				packages: readonly string[],
				pm: PackageManager,
		  ) => Promise<boolean>);
	run?: typeof runCommandWithDetail;
	packageManager?: PackageManager;
	/** Take what the CLI finds without asking (`--yes`). */
	yes?: boolean;
	/**
	 * Who answers questions about a directory source. Defaults to the terminal when there is
	 * one and `yes` isn't set; `null` asks nothing, as without a terminal.
	 */
	prompter?: Prompter | null;
	/** Reads a Python project; tests substitute their own Python. */
	inspectPython?: PythonInspector;
};

/** Undefined when nothing was added. */
export type AddedToConfig = {
	edit: ConfigEdit;
	configPath: string;
	created: boolean;
	install: "installed" | "skipped" | "failed";
	nextSteps: string[];
};

const SCRIPT_EXTENSION = /\.(?:ts|mts|cts|js|mjs|cjs)$/;

type PlannedAdd = {
	edit: ConfigEdit;
	/** The handler file to create beside neon.ts, for a function. */
	sourceFile?: string;
	/** What was decided for a Python function, and what to tell the developer about it. */
	python?: PythonFunctionPlan;
	next: string;
};

export const shellQuote = (value: string): string =>
	/^[\w@%+=:,./-]+$/.test(value)
		? value
		: `'${value.replace(/'/g, "'\\''")}'`;

/**
 * `explicitConfig` is the `--config` the user passed. The commands suggested afterwards must
 * carry it, or they would act on the project directory's `neon.ts` instead.
 */
const planAdd = (
	target: ConfigAddTarget,
	configPath: string,
	explicitConfig: string | undefined,
): PlannedAdd => {
	const language = TYPESCRIPT_EXTENSION.test(configPath) ? "ts" : "js";
	const cli = getCliName();
	const flag = explicitConfig
		? ` --config ${shellQuote(explicitConfig)}`
		: "";
	const provision = `Next: \`${cli} config plan${flag}\` to preview, \`${cli} config apply${flag}\` to provision.`;
	switch (target.kind) {
		case "realtime": {
			const realtime =
				target.allowedOrigins === undefined
					? true
					: { allowedOrigins: target.allowedOrigins };
			// Validate the same constraints `neon.ts` will enforce before writing the file.
			defineConfig({ preview: { realtime } });
			return {
				edit: {
					kind: "realtime",
					enabled: true,
					...(target.allowedOrigins !== undefined
						? { allowedOrigins: target.allowedOrigins }
						: {}),
				},
				next: provision,
			};
		}
		case "service":
			return {
				edit: { kind: "service", service: target.service },
				next: provision,
			};
		case "bucket":
			if (target.name.length < 1 || target.name.length > 255) {
				throw new Error("A bucket name must be 1-255 characters.");
			}
			// An object literal's `__proto__: {…}` sets the prototype instead of a property.
			if (target.name === "__proto__") {
				throw new Error('"__proto__" cannot be used as a bucket name.');
			}
			return {
				edit: {
					kind: "bucket",
					name: target.name,
					access: target.access ?? "private",
				},
				next: provision,
			};
		case "function": {
			assertFunctionSlug(target.slug);
			if (
				target.source !== undefined &&
				!SCRIPT_EXTENSION.test(target.source)
			) {
				throw new Error(
					`--source must be a .ts or .js file or an existing directory, got "${target.source}".`,
				);
			}
			const source = asRelativeModulePath(
				target.source ?? `functions/${target.slug}.${language}`,
			);
			return {
				edit: {
					kind: "function",
					slug: target.slug,
					name: target.name ?? target.slug,
					source,
				},
				sourceFile: resolve(dirname(configPath), source),
				next: functionNext(explicitConfig),
			};
		}
	}
};

/**
 * What to run after declaring a function. `neon dev` can't run a Python function yet (it
 * leaves one out with a warning), so for those only the deploy is suggested.
 */
const functionNext = (
	explicitConfig: string | undefined,
	runtime: "nodejs24" | "python314" = "nodejs24",
): string => {
	const cli = getCliName();
	if (explicitConfig) {
		return `Next: \`${cli} config apply --config ${shellQuote(explicitConfig)}\` to deploy.`;
	}
	return runtime === "python314"
		? `Next: \`${cli} config apply\` to deploy.`
		: `Next: \`${cli} dev\` to run it locally, \`${cli} config apply\` to deploy.`;
};

export const assertFunctionSlug = (slug: string): void => {
	if (FUNCTION_SLUG_PATTERN.test(slug)) return;
	const suggestion = deriveFunctionSlug(slug);
	throw new Error(
		`"${slug}" is not a valid function slug: use 1-20 lowercase letters and digits, no hyphens.` +
			(suggestion ? ` Try "${suggestion}".` : ""),
	);
};

const PYTHON_ONLY_FLAGS = "--entrypoint, --framework and --build";

const hasPythonFlags = (flags: PythonAddFlags | undefined): boolean =>
	flags !== undefined &&
	(flags.entrypoint !== undefined ||
		flags.framework !== undefined ||
		flags.build !== undefined);

/**
 * A function, from a handler file (as {@link planAdd} plans it) or from a source directory.
 * A directory is looked at once, here: what it looks like proposes a runtime, and for a
 * Python project an app and a build command, which the developer confirms. neon.ts then
 * says all of it, so deploys don't look again.
 */
const planFunctionAdd = async (
	target: Extract<ConfigAddTarget, { kind: "function" }>,
	configPath: string,
	explicitConfig: string | undefined,
	prompter: Prompter | undefined,
	inspectPython: PythonInspector | undefined,
): Promise<PlannedAdd> => {
	assertFunctionSlug(target.slug);
	const base = dirname(configPath);
	const dir =
		target.source !== undefined ? resolve(base, target.source) : undefined;
	if (
		dir === undefined ||
		!statSync(dir, { throwIfNoEntry: false })?.isDirectory()
	) {
		if (target.runtime === "python314" || hasPythonFlags(target.python)) {
			throw new Error(
				`A Python function's --source is its project directory, the one with its pyproject.toml${target.source !== undefined ? `, and ${target.source} isn't a directory` : ""}.`,
			);
		}
		return planAdd(target, configPath, explicitConfig);
	}
	// neon.ts is shared across machines, so the path is written with `/`. One on another
	// drive (Windows) has no relative form and stays absolute.
	const rel = relative(base, dir).split(sep).join("/");
	const source =
		rel === "" ? "." : isAbsolute(rel) ? rel : asRelativeModulePath(rel);
	const edit = {
		kind: "function" as const,
		slug: target.slug,
		name: target.name ?? target.slug,
		source,
	};

	const suggestion = await detectSourceRuntime({
		slug: target.slug,
		source: dir,
	});
	let runtime = target.runtime ?? suggestion?.runtime;
	if (prompter && target.runtime === undefined) {
		const because = (value: string) =>
			suggestion?.runtime === value
				? { description: `${source} has ${suggestion.found}` }
				: {};
		runtime = await prompter.select(
			"Runtime",
			[
				{
					title: "Python 3.14 (python314)",
					value: "python314" as const,
					...because("python314"),
				},
				{
					title: "Node.js 24 (nodejs24)",
					value: "nodejs24" as const,
					...because("nodejs24"),
				},
			],
			runtime ?? "python314",
		);
	}

	if (runtime !== "python314") {
		if (suggestion?.runtime !== "nodejs24") {
			throw new Error(
				`${source} has no index.ts, index.js or index.mjs for a Node function to start from${suggestion === undefined ? ", and no pyproject.toml for a Python one" : ""}.`,
			);
		}
		if (hasPythonFlags(target.python)) {
			throw new Error(
				`${PYTHON_ONLY_FLAGS} are for Python functions. Add --runtime python314.`,
			);
		}
		return { edit, next: functionNext(explicitConfig) };
	}

	if (
		!statSync(join(dir, "pyproject.toml"), {
			throwIfNoEntry: false,
		})?.isFile()
	) {
		throw new Error(
			`${source} has no pyproject.toml. A Python function's source is a uv project: run \`uv init --bare --python 3.14\` in it first.`,
		);
	}
	const python = await planPythonFunction({
		slug: target.slug,
		source: dir,
		shown: source,
		flags: target.python ?? {},
		prompter,
		...(inspectPython
			? {
					inspect: (entrypoint?: string) =>
						inspectPython({
							slug: target.slug,
							source: dir,
							entrypoint,
						}),
				}
			: {}),
		onDownload: () =>
			log.info(
				"Getting uv and Python 3.14 to read the project. This happens once per machine.",
			),
	});
	return {
		edit: {
			...edit,
			python: {
				entrypoint: python.entrypoint,
				...(python.build !== undefined ? { build: python.build } : {}),
			},
		},
		python,
		next: functionNext(explicitConfig, "python314"),
	};
};

/**
 * `--allowed-origin` replaces the list in neon.ts, which would delete a function that chooses
 * it per branch. The text doesn't show whether a name or a call is one, so the file is loaded.
 */
const assertNoOriginsFunction = async (
	path: string,
	shownPath: string,
): Promise<void> => {
	const { config } = await loadProjectConfig({
		path,
		unsetFunctionEnv: "omit",
	});
	if (realtimeOriginsPolicy(config) === undefined) return;
	throw new Error(
		`preview.realtime.allowedOrigins in ${shownPath} is a function of the branch, so --allowed-origin can't change it. Edit the function to return the new origins for the branches that need them.`,
	);
};

/**
 * Declare a service, feature, function, or bucket in the project's `neon.ts` with a text edit that
 * leaves the rest of the file alone, creating the file (and installing the config packages)
 * when the project has none. Local only, like `config init`.
 */
export const addToConfig = async (
	props: ConfigAddProps,
): Promise<AddedToConfig | undefined> => {
	const cwd = props.cwd ?? process.cwd();
	const location = {
		cwd,
		...(props.contextFile ? { contextFile: props.contextFile } : {}),
	};
	let existing: string | undefined;
	if (props.config) {
		existing = resolve(cwd, props.config);
		if (!existsSync(existing)) {
			throw new Error(`--config ${props.config} does not exist.`);
		}
	} else {
		existing = projectConfigPath(location);
	}
	const configPath = existing ?? join(projectDir(location), "neon.ts");
	const shown = (path: string) => relative(cwd, path) || path;

	const prompter =
		props.prompter === undefined
			? props.yes !== true && isInteractiveTerminal()
				? terminalPrompter
				: undefined
			: (props.prompter ?? undefined);
	let plan: PlannedAdd;
	try {
		plan =
			props.target.kind === "function"
				? await planFunctionAdd(
						props.target,
						configPath,
						props.config,
						prompter,
						props.inspectPython,
					)
				: planAdd(props.target, configPath, props.config);
	} catch (error) {
		// Cancelling a question is an answer, so it is reported, not raised.
		if (error instanceof PromptCancelled) {
			log.info("%s", error.message);
			return;
		}
		throw error;
	}
	if (plan.python) {
		// neon.ts runs the project's own @neon/config when it has one.
		const problem = pythonFunctionsConfigProblem(dirname(configPath));
		if (problem) throw new Error(problem);
	}
	const current = existing
		? readFileSync(existing, "utf8")
		: renderNeonConfig([]);
	if (
		existing &&
		props.target.kind === "realtime" &&
		props.target.allowedOrigins !== undefined &&
		hasComputedOrigins(current)
	) {
		await assertNoOriginsFunction(existing, shown(existing));
	}
	const { source, changes } = editNeonConfig(current, plan.edit);

	if (changes.length === 0) {
		if (
			props.target.kind === "service" ||
			props.target.kind === "realtime"
		) {
			log.info(
				"%s already has the requested configuration; nothing to change.",
				shown(configPath),
			);
			return;
		}
		throw new Error(
			`${shown(configPath)} already declares ${props.target.kind} "${
				props.target.kind === "function"
					? props.target.slug
					: props.target.name
			}". Edit it there, or pick another name.`,
		);
	}

	// Only a neon.ts that calls defineConfig runs the project's copy; a bare object export is
	// validated by the CLI's own.
	if (
		props.target.kind === "service" &&
		props.target.service === "search" &&
		callsDefineConfig(source)
	) {
		assertProjectConfigHasSearch(dirname(configPath));
	}

	// The handler goes first: a neon.ts pointing at a file that was never written fails at
	// deploy time, while a handler without a declaration is just a file.
	if (plan.sourceFile) {
		if (existsSync(plan.sourceFile)) {
			log.info(
				"Found an existing %s — leaving it untouched.",
				shown(plan.sourceFile),
			);
		} else {
			mkdirSync(dirname(plan.sourceFile), { recursive: true });
			const slug =
				props.target.kind === "function" ? props.target.slug : "";
			writeFileSync(
				plan.sourceFile,
				renderFunctionSource(
					slug,
					TYPESCRIPT_EXTENSION.test(plan.sourceFile) ? "ts" : "js",
				),
			);
			log.info("Created %s.", shown(plan.sourceFile));
		}
	}
	writeFileSync(configPath, source);
	log.info(
		"%s %s: %s.",
		existing ? "Updated" : "Created",
		shown(configPath),
		changes.join(", "),
	);
	for (const warning of plan.python?.warnings ?? [])
		log.warning("%s", warning);
	for (const note of plan.python?.notes ?? []) log.info("%s", note);

	const projectRoot = dirname(configPath);
	let install: AddedToConfig["install"] = "skipped";
	const nextSteps = [plan.next];
	if (!existing) {
		if (plan.python) {
			// The CLI loads neon.ts with its own @neon/config, so a Python-only repository
			// stays free of node_modules.
			log.info(
				"neon.ts needs no packages installed: the CLI brings its own @neon/config.",
			);
		} else {
			const wanted =
				typeof props.install === "function"
					? await props.install(
							missingDependencies(projectRoot),
							resolvePackageManager(projectRoot),
						)
					: props.install !== false;
			const ready = await ensureConfigPackages(projectRoot, {
				...props,
				install: wanted,
			});
			const missing = missingDependencies(projectRoot);
			if (!ready && missing.length > 0) {
				const pm = resolvePackageManager(projectRoot);
				nextSteps.unshift(
					`Install the Neon config packages: \`${installCommandFrom(projectRoot, pm, missing)}\``,
				);
			}
			if (wanted) install = ready ? "installed" : "failed";
		}
	}
	log.info("%s", plan.next);
	return {
		edit: plan.edit,
		configPath,
		created: !existing,
		install,
		nextSteps,
	};
};

export const addCmd = async (props: ConfigAddProps): Promise<void> => {
	await addToConfig(props);
};

export const command = "config";
export const describe = "Manage a branch with a neon.ts policy";
export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 config <sub-command> [options]")
		.options({
			"project-id": {
				describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
				type: "string",
			},
			branch: {
				describe: "Branch ID or name",
				type: "string",
			},
		})
		.middleware(fillSingleProject as any)
		.command(
			"status",
			"Show the branch's live Neon state",
			(yargs) =>
				yargs.options({
					"config-json": {
						describe:
							"Print only the branch's live config as neon.ts-shaped JSON " +
							"(services + branch tuning + preview), to stdout. Useful for " +
							"scripting or copying into a neon.ts.",
						type: "boolean",
						default: false,
					},
					"current-branch": {
						describe:
							"Print only the linked branch name from the local .neon file " +
							"(no network). Exits non-zero when no branch is pinned.",
						type: "boolean",
						default: false,
					},
					search: {
						describe:
							"Also report whether Lakebase Search is installed. Runs SQL on the " +
							"branch's compute, which wakes it if suspended.",
						type: "boolean",
						default: false,
					},
				}),
			(args) => status(args as any),
		)
		.command(
			"plan",
			"Show what `config apply` would change (dry run)",
			(yargs) =>
				yargs.options({
					config: {
						describe:
							"Path to a neon.ts policy (defaults to the neon.ts next to .neon, or in cwd without one)",
						type: "string",
					},
					...envFlag,
				}),
			(args) => planCmd(args as any),
		)
		.command(
			"apply",
			"Apply a neon.ts policy to the branch",
			(yargs) =>
				yargs.options({
					config: {
						describe:
							"Path to a neon.ts policy (defaults to the neon.ts next to .neon, or in cwd without one)",
						type: "string",
					},
					...envFlag,
					...applyFlags,
					...envPullFlag,
				}),
			(args) => applyCmd(args as any),
		)
		.command(
			"add",
			"Add a service, function, or bucket to neon.ts (creates it if missing)",
			(yargs) =>
				yargs
					.command(
						"auth",
						"Enable Neon Auth (auth: true)",
						addSharedOptions,
						(args) =>
							addCmd(
								addProps(args, {
									kind: "service",
									service: "auth",
								}),
							),
					)
					.command(
						"data-api",
						'Enable the Data API (dataApi: true) and Neon Auth, which the default provider requires. For an external identity provider, set dataApi.authProvider to "external" instead',
						addSharedOptions,
						(args) =>
							addCmd(
								addProps(args, {
									kind: "service",
									service: "data-api",
								}),
							),
					)
					.command(
						"search",
						"Enable Lakebase Search (search: true). `config apply` installs the lakebase_vector and lakebase_text extensions on Postgres 16 or later",
						addSharedOptions,
						(args) =>
							addCmd(
								addProps(args, {
									kind: "service",
									service: "search",
								}),
							),
					)
					.command(
						"ai-gateway",
						"Enable the AI Gateway (aiGateway: true)",
						addSharedOptions,
						(args) =>
							addCmd(
								addProps(args, {
									kind: "service",
									service: "ai-gateway",
								}),
							),
					)
					.command(
						"realtime",
						"Enable Realtime (preview.realtime: true)",
						(yargs) =>
							addSharedOptions(yargs).option("allowed-origin", {
								describe:
									'Allowed browser origin (repeatable), for every branch. "*" allows every origin',
								type: "array",
								string: true,
							}),
						(args) =>
							addCmd(
								addProps(args, {
									kind: "realtime",
									...(args.allowedOrigin !== undefined
										? {
												allowedOrigins:
													args.allowedOrigin,
											}
										: {}),
								}),
							),
					)
					.command(
						"function <slug>",
						"Declare a Neon Function: a new handler file, or an existing Node or Python project",
						functionAddBuilder,
						async (args) => {
							await functionAddHandler(args);
						},
					)
					.command(
						"bucket <name>",
						"Declare an Object Storage bucket",
						(yargs) =>
							addSharedOptions(yargs)
								.example(
									"$0 config add bucket assets --access public_read",
									"Declares a bucket that allows anonymous reads",
								)
								.positional("name", {
									describe: "Bucket name",
									type: "string",
									demandOption: true,
								})
								.options({
									access: {
										describe:
											"Anonymous access: private requires credentials, public_read allows anonymous reads",
										type: "string",
										choices: [
											"private",
											"public_read",
										] as const,
										default: "private" as const,
									},
								}),
						(args) =>
							addCmd(
								addProps(args, {
									kind: "bucket",
									name: args.name,
									access: args.access,
								}),
							),
					),
		)
		.command(
			"init",
			"Scaffold a neon.ts policy and install the Neon config packages",
			(yargs) =>
				yargs.strict().options({
					install: {
						describe:
							"Install @neon/config and @neon/env if they're missing. " +
							"On by default; use --no-install to just print the command.",
						type: "boolean",
						default: true,
					},
					services: servicesOption({
						key: "services",
						allowed: NEON_SERVICES,
						describe: "Services the scaffolded neon.ts declares",
						also:
							"postgres alone writes the starter policy; every branch has Postgres. " +
							"Omitted: pick interactively on a terminal, starter policy in " +
							"CI or without a TTY.",
					}),
					"from-branch": {
						describe:
							"Seed neon.ts from a branch's live Neon state instead of asking. Uses the " +
							"branch pinned in .neon, or --branch <name|id>, or the project's default " +
							"branch. Needs credentials and a project.",
						type: "boolean",
						// No `default`: yargs counts a defaulted key as provided, so
						// `default: false` makes `conflicts` reject every `--services` run.
						conflicts: "services",
					},
				}),
			(args) =>
				initCmd({
					...(args as any),
					// `args` is untyped here, and "flag omitted" has to stay distinct from
					// "flag given" — it decides whether the picker runs at all.
					services: servicesFlagValue(args.services),
				}),
		);

export const handler = (args: yargs.Argv) => {
	return args;
};

/**
 * A branch's live state, plus that state projected into the `neon.ts`-shaped
 * {@link NeonConfigView}. Shared by `config status` and `config init --from-branch` so both
 * read the branch through one path: what `status --search --config-json` prints is what
 * `init --from-branch` writes. `search` reads Lakebase Search, which runs SQL on the compute.
 *
 * The pulled `config` carries the branch's tuning inside a closure that JSON can't render, so
 * it is resolved against the live branch target first.
 */
const liveConfigView = async (opts: {
	projectId: string;
	branchId: string;
	/** Read Lakebase Search, which runs SQL on the branch's compute. */
	search: boolean;
	apiKey?: string;
	apiHost?: string;
	runtimeApi?: NeonApi;
}): Promise<{
	live: Awaited<ReturnType<typeof inspect>>;
	view: NeonConfigView;
}> => {
	const live = await inspect({
		projectId: opts.projectId,
		branchId: opts.branchId,
		...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
		...(opts.apiHost ? { apiHost: opts.apiHost } : {}),
		...(opts.runtimeApi ? { api: opts.runtimeApi } : {}),
		search: opts.search,
	});
	const resolved = resolveConfig(live.config, {
		name: live.branch.name,
		id: live.branch.id,
		exists: true,
		isDefault: live.branch.isDefault,
		isProtected: live.branch.protected,
		...(live.branch.parent ? { parentId: live.branch.parent } : {}),
		...(live.branch.expiresAt ? { expiresAt: live.branch.expiresAt } : {}),
	});
	return { live, view: toNeonConfigView(resolved, live.preview) };
};

const loadEnvFileIfGiven = (env?: string): void => {
	// Function env reads process.env when neon.ts is evaluated.
	if (!env) return;
	const applied = loadEnvFileIntoProcess(env);
	log.debug(
		"Loaded %d var(s) from %s into the environment: %s",
		applied.length,
		env,
		applied.join(", "),
	);
};

const loadConfig = async (props: ConfigProps): Promise<LoadedConfig> => {
	loadEnvFileIfGiven(props.env);
	return await loadProjectConfig({
		contextFile: props.contextFile,
		...(props.config ? { path: props.config } : {}),
	});
};

export const status = async (props: ConfigProps): Promise<void> => {
	// `--current-branch` short-circuits here (before resolveBranchRef), so it wins
	// over --config-json and ignores --output. See ConfigProps.currentBranch / isCurrentBranchProbe.
	if (props.currentBranch) {
		const branch = contextBranch(readContextFile(props.contextFile));
		if (branch) {
			process.stdout.write(`${branch}\n`);
		} else {
			// No branch pinned: hint on stderr and exit non-zero (grep-style) so a prompt's
			// `when` hides the segment cleanly instead of rendering a bare icon.
			log.info(
				`No branch pinned. Run \`${getCliName()} checkout <branch>\` to pin a branch and pull its env vars.`,
			);
			process.exitCode = 1;
		}
		return;
	}

	const branch = await resolveBranchRef(props);
	// `--config-json` is a script-friendly mode that emits only JSON to stdout, so keep it
	// pristine; the regular human view gets the "which branch am I inspecting" guardrail.
	if (!props.configJson) {
		announceTargetBranch(props, branch, "Inspecting branch");
	}
	const { live, view: configView } = await liveConfigView({
		projectId: props.projectId,
		branchId: branch.branchId,
		search: props.search === true,
		...(props.apiKey ? { apiKey: props.apiKey } : {}),
		...(props.apiHost ? { apiHost: props.apiHost } : {}),
		...(props.runtimeApi ? { runtimeApi: props.runtimeApi } : {}),
	});

	// `--config-json`: emit just the neon.ts-shaped config to stdout (script-friendly,
	// copy-paste-able), regardless of the global --output.
	if (props.configJson) {
		process.stdout.write(`${JSON.stringify(configView, null, 2)}\n`);
		return;
	}

	// Machine output: the live project/branch with the raw `config` replaced by the resolved
	// neon.ts-shaped view.
	if (props.output !== "table") {
		writer(props).end(
			{ project: live.project, branch: live.branch, config: configView },
			{ fields: INSPECT_FIELDS },
		);
		return;
	}
	writeStatusTables(props, live, configView);
};

const STATUS_FIELDS = [
	"project",
	"region",
	"postgres_version",
	"organization",
	"branch",
	"parent",
	"default",
	"protected",
	"expires_at",
	"auth",
	"data_api",
	"search",
	"realtime",
	"realtime_origins",
	"compute",
	"scale_to_zero",
	"ttl",
] as const;

const formatComputeUnits = (
	settings: NonNullable<
		NonNullable<NeonConfigView["branch"]>["postgres"]
	>["computeSettings"],
): string | undefined => {
	const min = settings?.autoscalingLimitMinCu;
	const max = settings?.autoscalingLimitMaxCu;
	if (min === undefined && max === undefined) return undefined;
	if (min === undefined) return `max ${max} CU`;
	if (max === undefined) return `min ${min} CU`;
	return min === max ? `${min} CU` : `${min}-${max} CU`;
};

/** Human `status`: one summary block, then a table per reported resource kind. */
const writeStatusTables = (
	props: ConfigProps,
	live: Awaited<ReturnType<typeof inspect>>,
	view: NeonConfigView,
) => {
	const compute = view.branch?.postgres?.computeSettings;
	const suspend = compute?.suspendTimeout;
	const realtime = view.preview?.realtime;
	const out = writer(props);
	out.write(
		{
			project: `${live.project.name} (${live.project.id})`,
			region: live.project.region,
			postgres_version: live.project.pgVersion,
			organization: live.project.orgId,
			branch: `${live.branch.name} (${live.branch.id})`,
			parent: live.branch.parent,
			default: live.branch.isDefault ? "yes" : "no",
			protected: live.branch.protected ? "yes" : "no",
			expires_at: live.branch.expiresAt,
			// Only an enabled toggle is reported; absence is not proof a service is off.
			auth: view.auth ? "enabled" : undefined,
			data_api: view.dataApi ? "enabled" : undefined,
			search: view.search ? "enabled" : undefined,
			realtime: realtime ? "enabled" : undefined,
			realtime_origins:
				realtime === undefined
					? undefined
					: realtime === true
						? "any"
						: realtime.allowedOrigins.join(", "),
			compute: formatComputeUnits(compute),
			scale_to_zero:
				suspend === undefined
					? undefined
					: suspend === false
						? "off"
						: String(suspend),
			ttl: view.branch?.ttl,
		},
		{ fields: STATUS_FIELDS, humanTitle: "Status" },
	);
	const functions = Object.entries(view.preview?.functions ?? {}).map(
		([slug, fn]) => ({ slug, name: fn.name }),
	);
	if (functions.length > 0) {
		out.write(functions, {
			fields: ["slug", "name"],
			humanTitle: "Functions",
		});
	}
	const buckets = Object.entries(view.preview?.buckets ?? {}).map(
		([name, bucket]) => ({ name, access: bucket.access }),
	);
	if (buckets.length > 0) {
		out.write(buckets, {
			fields: ["name", "access"],
			humanTitle: "Buckets",
		});
	}
	const credentials = (view.preview?.credentials ?? []).map((credential) => ({
		id: credential.id,
		name: credential.name,
		scopes: credential.scopes.join(", "),
		last_used_at: credential.lastUsedAt,
	}));
	if (credentials.length > 0) {
		out.write(credentials, {
			fields: ["id", "name", "scopes", "last_used_at"],
			humanTitle: "Credentials",
		});
	}
	out.end();
};

const functionCache = ({
	configDir,
}: {
	configDir?: string;
}): { functionCacheDir?: string } =>
	configDir ? { functionCacheDir: functionCacheDir(configDir) } : {};

export const planCmd = async (props: ConfigProps): Promise<void> => {
	const { config, resolvedPath } = await loadConfig(props);
	const branch = await resolveBranchRef(props);
	announceTargetBranch(props, branch, "Planning against branch");
	const branchId = branch.branchId;
	const bundleWarnings = new Map<string, string[]>();
	const cache = functionCache(props);
	const result = await plan(config, {
		projectId: props.projectId,
		branchId,
		...cache,
		bundleFunction: (fn: ResolvedFunctionConfig) => {
			const messages: string[] = [];
			bundleWarnings.set(`function:${fn.slug}`, messages);
			return neonctlBundler({
				configPath: resolvedPath,
				contextFile: props.contextFile,
				envFile: props.env,
				...cache,
			})(fn, (message) => messages.push(message));
		},
		...(props.apiKey ? { apiKey: props.apiKey } : {}),
		...(props.apiHost ? { apiHost: props.apiHost } : {}),
		...(props.runtimeApi ? { api: props.runtimeApi } : {}),
	});
	for (const change of result.applied) {
		for (const message of bundleWarnings.get(change.identifier) ?? [])
			log.warning(message);
	}
	const services = utilizedServices(config);
	reportPushResult(props, result, "plan", services);
	if (
		result.conflicts.some(
			(conflict) =>
				// apply refuses these whatever the flags.
				conflict.field === "runtime" ||
				(conflict.field === "search" &&
					conflict.current === "unavailable") ||
				(conflict.field === "customDomain" &&
					!reasonAllowsUpdateExisting(conflict.reason)),
		)
	) {
		process.exitCode = 1;
	}
};

const warnDeprecatedPreview = (config: Config, target?: BranchTarget): void => {
	const message = previewGaWarningForConfig(config, target);
	if (message) log.warning("%s", message);
};

const warningTargetFromResolved = (branch: {
	branchName: string;
	branchId: string;
	isDefault?: boolean;
	isProtected?: boolean;
	parentId?: string;
	expiresAt?: string;
}): BranchTarget => ({
	name: branch.branchName,
	id: branch.branchId,
	exists: true,
	...(branch.isDefault !== undefined ? { isDefault: branch.isDefault } : {}),
	...(branch.isProtected !== undefined
		? { isProtected: branch.isProtected }
		: {}),
	...(branch.parentId ? { parentId: branch.parentId } : {}),
	...(branch.expiresAt ? { expiresAt: branch.expiresAt } : {}),
});

const warningTargetForExistingBranch = async (props: {
	projectId: string;
	branchId: string;
	branchName?: string;
	apiKey?: string;
	apiHost?: string;
	runtimeApi?: NeonApi;
}): Promise<BranchTarget> => {
	if (props.runtimeApi) {
		const branches = await props.runtimeApi.listBranches(props.projectId);
		const branch = branches.find((listed) => listed.id === props.branchId);
		if (branch) {
			return {
				name: branch.name,
				id: branch.id,
				exists: true,
				isDefault: branch.isDefault,
				isProtected: branch.protected,
				...(branch.parentId ? { parentId: branch.parentId } : {}),
				...(branch.expiresAt ? { expiresAt: branch.expiresAt } : {}),
			};
		}
	}
	if (props.apiKey) {
		const apiClient = getApiClient({
			apiKey: props.apiKey,
			...(props.apiHost ? { apiHost: props.apiHost } : {}),
		});
		const { data } = await apiClient.listProjectBranches({
			projectId: props.projectId,
		});
		const found = data.branches.find(
			(listed) => listed.id === props.branchId,
		);
		if (found) {
			return {
				name: found.name ?? props.branchName ?? props.branchId,
				id: found.id,
				exists: true,
				isDefault: found.default === true,
				isProtected: found.protected === true,
				...(found.parent_id ? { parentId: found.parent_id } : {}),
				...(found.expires_at ? { expiresAt: found.expires_at } : {}),
			};
		}
	}
	return {
		name: props.branchName ?? props.branchId,
		id: props.branchId,
		exists: true,
		isDefault: false,
	};
};

const warnDeprecatedPreviewOnCreate = async (
	config: Config,
	props: {
		projectId: string;
		branchId: string;
		branchName: string;
		apiKey?: string;
		apiHost?: string;
		runtimeApi?: NeonApi;
	},
): Promise<void> => {
	try {
		const listed = await warningTargetForExistingBranch(props);
		warnDeprecatedPreview(config, { ...listed, exists: false });
	} catch {
		warnDeprecatedPreview(config, {
			name: props.branchName,
			id: props.branchId,
			exists: false,
			isDefault: false,
		});
	}
};

export const applyCmd = async (props: ConfigProps): Promise<void> => {
	const { config, resolvedPath } = await loadConfig(props);
	const branch = await resolveBranchRef(props);
	announceTargetBranch(props, branch, "Applying to branch");
	warnDeprecatedPreview(config, warningTargetFromResolved(branch));
	const branchId = branch.branchId;

	// Lifecycle hooks (Preview): `deploy` never creates a branch, so the branch shape is
	// already fully known from `resolveBranchRef` — no extra API call needed.
	const cwd = process.cwd();
	const git = readGitContext(cwd);
	const event: DeployEvent = { type: "neon-deploy" };
	const hooks = config.experimental?.hooks;
	const hookBranch: HookBranch = {
		projectId: props.projectId,
		id: branch.branchId,
		name: branch.branchName,
		created: false,
		isDefault: branch.isDefault ?? false,
		isProtected: branch.isProtected ?? false,
		...(branch.parentId ? { parentId: branch.parentId } : {}),
		...(branch.expiresAt ? { expiresAt: branch.expiresAt } : {}),
	};
	let result: PushResult;
	let declined = false;
	const cache = functionCache(props);
	try {
		result = await apply(config, {
			projectId: props.projectId,
			branchId,
			...(props.apiKey ? { apiKey: props.apiKey } : {}),
			...(props.apiHost ? { apiHost: props.apiHost } : {}),
			...(props.runtimeApi ? { api: props.runtimeApi } : {}),
			...(props.updateExisting || props.yes
				? { updateExisting: true }
				: {}),
			resendAuthSecrets: props.updateExisting === true,
			...(props.allowProtected || props.yes
				? { allowProtectedBranch: true }
				: {}),
			confirm: async (context) => {
				if (context.overrides.length > 0) {
					reportConflicts(props, context.overrides);
				}
				if (!canPrompt(props)) return false;
				const proceed = await askToApply(context);
				declined = !proceed;
				return proceed;
			},
			// After the confirmation, so a declined deploy does not run the hook either.
			...(hooks?.deploy?.before
				? {
						beforeMutations: () =>
							runDeployBeforeHook({
								hooks,
								branch: hookBranch,
								git,
								event,
								cwd,
							}),
					}
				: {}),
			...cache,
			bundleFunction: neonctlBundler({
				configPath: resolvedPath,
				contextFile: props.contextFile,
				envFile: props.env,
				...cache,
			}),
			...(props.wait === false ? { waitForFunctionBuilds: false } : {}),
			onWaitForFunctionBuilds: logWaitForFunctionBuilds,
		});
	} catch (err) {
		if (err instanceof PushAbortedError) {
			throw new Error(
				declined
					? `Aborted: nothing was applied to branch "${err.branchName}".`
					: abortedApplyMessage(err),
			);
		}
		// With a `confirm` callback, only conflicts `--update-existing` cannot resolve throw
		// here; drift goes through `confirm` and aborts above.
		if (err instanceof PushConflictError) {
			reportConflicts(props, err.conflicts);
			throw new Error(
				"The policy conflicts with remote state. --update-existing will not resolve every conflict shown above.",
			);
		}
		if (isPlatformError(err) && Array.isArray(err.details?.applied)) {
			const applied = err.details.applied;
			const out = writer(props);
			if (props.output === "json" || props.output === "yaml") {
				out.end({ applied, error: err.message }, { fields: [] });
			} else {
				out.text(
					`${renderAppliedChanges(applied, "Applied before failure", { color: props.color !== false })}\n`,
				);
			}
		}
		throw err;
	}
	reportPushResult(props, result, "apply", utilizedServices(config));

	// After a successful apply/deploy, write the branch's Neon env vars to a local .env —
	// the same bundled convenience as `link` / `checkout`, so the branch is immediately
	// usable for local dev. `--no-env-pull` opts out; a pull failure degrades to a warning
	// (the apply already succeeded). See autoPullEnvAfterPin.
	await autoPullEnvAfterPin(
		{ ...props, envPull: props.envPull !== false },
		branch,
	);

	// `deploy.after` (Preview): runs once the apply has succeeded. Env is resolved in-memory
	// here regardless of `--no-env-pull`, so a migration hook always has a connection string.
	// A hook failure degrades to a warning — the apply already succeeded.
	if (hooks?.deploy?.after) {
		const env = await resolveHookEnv(config, {
			projectId: props.projectId,
			branch: branchId,
			...(props.apiKey ? { apiKey: props.apiKey } : {}),
			...(props.apiHost ? { apiHost: props.apiHost } : {}),
			...(props.runtimeApi ? { api: props.runtimeApi } : {}),
		});
		if (env) {
			await runDeployAfterHook({
				hooks,
				branch: hookBranch,
				env,
				result,
				git,
				event,
				cwd,
			});
		}
	}

	const authSteps = declaredNeonServices(config).includes("auth")
		? authWiringSteps(dirname(resolvedPath))
		: undefined;
	if (authSteps) {
		log.warning(
			"Neon Auth is enabled on the branch, but this Next.js app does not depend on @neon/auth, so /api/auth/get-session returns 404 until these steps are done:",
		);
		for (const step of authSteps) log.info(`  ${step}`);
	}
};

type ReportMode = "plan" | "apply";

/**
 * Human-readable list of the services a `neon.ts` policy utilizes on the branch, shown under
 * the plan/apply table. Postgres is always present (every branch has it); the rest are listed
 * only when the policy declares them. This deliberately surfaces services that produce **no**
 * plan step — notably the AI Gateway, which is always available and only needs a scoped branch
 * credential (not a provisioning step) — so adding `aiGateway` to a neon.ts isn't
 * mistaken for being silently dropped. Service enablement is static top-level config (it never
 * lives in the per-branch closure), so reading it straight off `config` is accurate.
 */
const utilizedServices = (config: Config): string[] => [
	NEON_SERVICE_LABELS.postgres,
	...declaredNeonServices(config).map(
		(service) => NEON_SERVICE_LABELS[service],
	),
	...(declaresSearch(config) ? ["Lakebase Search"] : []),
];

/**
 * Render a {@link PushResult}. JSON/YAML output emits the raw result (plus a `services`
 * summary) verbatim so it can be piped; the human-readable path renders the actual changes
 * (dropping noops) and any blocking conflicts as a `git diff`-style report, or a "nothing to
 * do" line when both are empty — and always closes with the list of services the policy
 * utilizes so a service that produces no plan step (Postgres, or the credential-gated AI
 * Gateway) isn't mistaken for being missing from the plan above.
 *
 * The diff is asymmetric on purpose (see the CLI's `neon diff`): **service** changes are
 * additions with no "before", so they list as `+`/`~` lines; **branch setting** changes have
 * a natural before→after, so conflicts render as a sorted `current → desired` diff. Planned
 * branch updates (under `--update-existing`) carry only the new value, so they render
 * desired-only for now (the previous value isn't threaded through the runtime yet).
 */
const reportPushResult = (
	props: ConfigProps,
	result: PushResult,
	mode: ReportMode,
	services: string[],
): void => {
	if (props.output === "json" || props.output === "yaml") {
		writer(props).end({ ...result, services }, { fields: [] });
		return;
	}

	const appliedChanges = result.applied.filter(
		(change) => change.action !== "noop",
	);

	// Deployed functions carry their invocation URL in the change details — collect them so
	// we can list where to call each function without digging through the raw details blob.
	// Keyed by slug so a function never shows twice.
	const functionUrlBySlug = new Map<string, string>();
	for (const change of result.applied) {
		const slug = change.details?.slug;
		const invocationUrl = change.details?.invocationUrl;
		if (typeof slug === "string" && typeof invocationUrl === "string") {
			functionUrlBySlug.set(slug, invocationUrl);
		}
	}

	// chalk self-detects TTY/NO_COLOR; `--no-color` (props.color === false) forces plain.
	const color = props.color !== false;
	const out = writer(props);
	for (const notice of result.notices ?? []) out.text(`${notice}\n`);
	const noChanges =
		appliedChanges.length === 0 && result.conflicts.length === 0;

	const appliedText = renderAppliedChanges(
		appliedChanges,
		mode === "plan" ? "Planned changes" : "Applied changes",
		{ color },
	);
	if (appliedText) out.text(`${appliedText}\n`);

	if (result.conflicts.length > 0) {
		const conflictText = renderBranchSettingConflicts(result.conflicts, {
			color,
		});
		if (conflictText) out.text(`\n${conflictText}\n`);
		for (const conflict of result.conflicts) {
			if (!reasonAllowsUpdateExisting(conflict.reason)) {
				out.text(`  ! ${conflict.field}: ${conflict.reason}\n`);
			}
		}
	}

	const followup = renderCustomDomainFollowup(result, { color });
	if (followup) out.text(`\n${followup}\n`);

	// Function URLs are a plain list rather than a table: an invocation URL can be 70+ chars,
	// which makes any bordered table overflow and wrap awkwardly in a normal terminal. A list
	// lets each URL reflow on its own line, and stays copy-pasteable.
	if (functionUrlBySlug.size > 0) {
		const heading =
			mode === "plan" ? "Function URLs (after apply)" : "Function URLs";
		out.text(`\n${isCi() ? heading : chalk.bold(heading)}\n`);
		for (const [slug, invocationUrl] of functionUrlBySlug) {
			out.text(`  • ${slug}: ${invocationUrl}\n`);
		}
	}

	if (noChanges && !result.notices?.length) {
		log.info(
			result.warnings.length > 0
				? "No changes to declared resources."
				: `No changes — branch ${result.branchName} already matches the policy.`,
		);
	}
	out.text(`\nUtilized services: ${services.join(", ")}\n`);
};

const askToApply = async (context: PushConfirmContext): Promise<boolean> => {
	const branch = JSON.stringify(context.branchName);
	const message =
		context.protectedBranch && context.overrideUpdates
			? `Branch ${branch} is protected, and this overrides the settings shown above. Apply anyway?`
			: context.protectedBranch
				? `Branch ${branch} is protected. Apply to it anyway?`
				: `Override the settings shown above on branch ${branch}?`;
	const { default: prompts } = await import("prompts");
	const { proceed } = await prompts({
		type: "confirm",
		name: "proceed",
		message,
		initial: false,
	});
	return proceed === true;
};

/** Without a terminal there is no one to ask, so name the flags that answer the question. */
const abortedApplyMessage = (err: PushAbortedError): string => {
	const branch = JSON.stringify(err.branchName);
	const isProtected = err.reasons.includes("protected-branch");
	const overrides = err.reasons.includes("override-updates");
	if (isProtected && overrides) {
		return `Branch ${branch} is protected and its settings differ from the policy. Re-run with -y (or --allow-protected --update-existing) to apply the changes shown above.`;
	}
	if (isProtected) {
		return `Branch ${branch} is protected. Re-run with --allow-protected (or -y) to apply to it.`;
	}
	return "Branch settings conflict with the policy. Re-run with --update-existing (or -y) to apply the changes shown above.";
};

/**
 * Render the branch-setting {@link ConflictReport}s a bare `apply` refused to override (drift
 * without `--update-existing`) as the git-style before→after diff. JSON/YAML output emits the
 * structured conflicts so it can be piped; the human path prints the sorted diff followed by
 * any conflict whose fix is *not* `--update-existing` (e.g. an immutable "no endpoint" case),
 * so nothing the library's error message carried is lost.
 */
const reportConflicts = (
	props: ConfigProps,
	conflicts: readonly ConflictReport[],
): void => {
	if (props.output === "json" || props.output === "yaml") {
		writer(props).end({ conflicts }, { fields: [] });
		return;
	}
	const out = writer(props);
	const text = renderBranchSettingConflicts([...conflicts], {
		color: props.color !== false,
	});
	if (text) out.text(`${text}\n`);
	for (const conflict of conflicts) {
		if (!reasonAllowsUpdateExisting(conflict.reason)) {
			out.text(`  ! ${conflict.field}: ${conflict.reason}\n`);
		}
	}
};

/**
 * Apply a `neon.ts` policy to a **freshly created** branch (used by `neonctl checkout`
 * when it creates a branch). No-op when there is no `neon.ts` on the path from cwd up to
 * the repo root — checkout still succeeds, it just has no policy to apply.
 *
 * The branch was just created by us, so we apply non-interactively (`updateExisting` /
 * `allowProtectedBranch`) — there is no pre-existing state a user would be surprised to
 * see overridden. Functions are bundled with neonctl's own esbuild helper.
 */
export const applyPolicyOnCreate = async (props: {
	projectId: string;
	branchId: string;
	branchName?: string;
	apiKey?: string;
	apiHost?: string;
	runtimeApi?: NeonApi;
	/** Directory the project (`neon.ts`) is resolved from. Defaults to the process cwd. */
	cwd?: string;
	/** The effective `--context-file`; its directory is the project directory. */
	contextFile?: string;
	/** The CLI config directory; its deployment cache is shared with `deploy` and `plan`. */
	configDir?: string;
	/** Global `--color` flag; `false` forces the plain-text diff. */
	color?: boolean;
	env?: string;
}): Promise<void> => {
	loadEnvFileIfGiven(props.env);
	let config: Config;
	let configPath: string;
	try {
		({ config, resolvedPath: configPath } = await loadProjectConfig({
			...(props.cwd ? { cwd: props.cwd } : {}),
			...(props.contextFile ? { contextFile: props.contextFile } : {}),
		}));
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/Could not find a Neon config file/i.test(message)) return;
		throw err;
	}

	try {
		warnDeprecatedPreview(
			config,
			await warningTargetForExistingBranch({
				projectId: props.projectId,
				branchId: props.branchId,
				...(props.branchName ? { branchName: props.branchName } : {}),
				...(props.apiKey ? { apiKey: props.apiKey } : {}),
				...(props.apiHost ? { apiHost: props.apiHost } : {}),
				...(props.runtimeApi ? { runtimeApi: props.runtimeApi } : {}),
			}),
		);
	} catch {
		warnDeprecatedPreview(config);
	}

	log.info("Applying neon.ts policy to the new branch…");
	const cache = functionCache(props);
	const result = await apply(config, {
		projectId: props.projectId,
		branchId: props.branchId,
		...(props.apiKey ? { apiKey: props.apiKey } : {}),
		...(props.apiHost ? { apiHost: props.apiHost } : {}),
		...(props.runtimeApi ? { api: props.runtimeApi } : {}),
		...cache,
		updateExisting: true,
		resendAuthSecrets: false,
		allowProtectedBranch: true,
		bundleFunction: neonctlBundler({
			configPath,
			contextFile: props.contextFile,
			envFile: props.env,
			...cache,
		}),
		onWaitForFunctionBuilds: logWaitForFunctionBuilds,
	});
	logPolicyResult(result, { color: props.color !== false });
};

function logWaitForFunctionBuilds(slugs: readonly string[]): void {
	log.info("Waiting for Function builds to finish: %s…", slugs.join(", "));
}

/**
 * Report what applying a `neon.ts` policy changed, using the same `field → value` diff
 * `deploy` prints (see {@link renderAppliedChanges}) rather than a bare list of change
 * identifiers — the identifier alone repeats the branch name once per change and never says
 * *what* was applied, which is the only interesting part on a freshly created branch.
 */
const logPolicyResult = (
	result: PushResult,
	opts: { color: boolean },
): void => {
	const changes = result.applied.filter((c) => c.action !== "noop");
	for (const notice of result.notices ?? []) log.info("%s", notice);
	if (changes.length === 0 && result.conflicts.length === 0) {
		log.info("neon.ts applied — no changes were needed.");
		const followup = renderCustomDomainFollowup(result, opts);
		if (followup) log.info("%s", followup);
		return;
	}
	if (changes.length > 0) {
		log.info(
			"%s",
			renderAppliedChanges(
				changes,
				`neon.ts applied — ${changes.length} change${changes.length === 1 ? "" : "s"}:`,
				opts,
			),
		);
	}
	if (result.conflicts.length > 0) {
		const conflictText = renderBranchSettingConflicts(
			result.conflicts,
			opts,
		);
		if (conflictText) log.info("%s", conflictText);
		for (const conflict of result.conflicts) {
			if (!reasonAllowsUpdateExisting(conflict.reason)) {
				log.info("  ! %s: %s", conflict.field, conflict.reason);
			}
		}
	}
	const followup = renderCustomDomainFollowup(result, opts);
	if (followup) log.info("%s", followup);
};

/**
 * The unset variables because of which the new branch `branchName` gets no Functions. Those that
 * the branch provides can't be set before it exists. A missing one of your own is an error once a
 * deploy was prepared, with `--env` or with a variable in the environment, so that one forgotten
 * secret in CI doesn't skip the deploy.
 */
const unpreparedVariables = (
	config: Config,
	{ branchName, env: envFile }: { branchName: string; env?: string },
): { fromBranch: string[]; own: string[] } => {
	// Under another name, a short value such as a fallback of "1" would match by accident.
	const isFromOutside = (key: string, value: string) =>
		value === process.env[key] ||
		(value.length >= 8 && Object.values(process.env).includes(value));
	const prepared =
		envFile !== undefined ||
		Object.values(authoredFunctions(config)).some(({ env }) =>
			Object.entries(env ?? {}).some(([key, entry]) => {
				const value =
					typeof entry === "string"
						? entry
						: entry.required === true && entry.value;
				return value ? isFromOutside(key, value) : false;
			}),
		);
	const provided = envServiceKeys([
		"postgres",
		...declaredNeonServices(config),
	]);
	const target = { name: branchName, exists: false };
	if (prepared) assertFunctionEnv(withoutVariables(config, provided), target);
	const missing = [
		...new Set(missingFunctionEnv(config, target).map(({ key }) => key)),
	];
	return {
		fromBranch: missing.filter((key) => provided.has(key)),
		own: missing.filter((key) => !provided.has(key)),
	};
};

/** The Functions of `config`, which don't declare the variables in `names`. */
const withoutVariables = (
	config: Config,
	names: ReadonlySet<string>,
): Pick<Config, "functions"> => ({
	functions: Object.fromEntries(
		Object.entries(authoredFunctions(config)).map(([slug, fn]) => [
			slug,
			{
				...fn,
				env: Object.fromEntries(
					Object.entries(fn.env ?? {}).filter(
						([key]) => !names.has(key),
					),
				),
			},
		]),
	),
});

const authoredFunctions = (config: Config) =>
	config.functions ?? config.preview?.functions ?? {};

const withoutFunctions = (config: Config): Config => {
	const { functions: _, triggers: __, preview, ...rest } = config;
	if (preview === undefined) return rest;
	const { functions: ___, ...others } = preview;
	return Object.keys(others).length > 0 ? { ...rest, preview: others } : rest;
};

/**
 * Create a branch **from** the local `neon.ts` policy. Returns `null` when there is no
 * `neon.ts` on the path from cwd up to the repo root, so `neonctl checkout` can fall back to a
 * bare branch create.
 *
 * Unlike a bare create followed by {@link applyPolicyOnCreate}, this evaluates the policy for
 * the **new** branch (`exists: false`): the runtime branches from the policy's `parent` and
 * brings the branch up with its declared TTL / compute settings / services. That's what makes
 * a policy keyed on `!branch.exists` (the common "only configure new branches" shape) take
 * effect on the very first `checkout` — a bare create + `apply` always saw `exists: true` and
 * skipped that block.
 *
 * Applying the policy includes a deploy of its Functions, which {@link unpreparedVariables} can
 * leave out.
 *
 * A branch that was created but whose policy failed to apply is reported through
 * `policyFailure` rather than thrown: the branch is real, so `checkout` still needs to pin it
 * (see the handler) instead of leaving it stranded behind an unchanged `.neon`.
 */
export const createBranchFromPolicyOnCheckout = async (props: {
	projectId: string;
	branchName: string;
	apiKey?: string;
	apiHost?: string;
	runtimeApi?: NeonApi;
	/** Directory the project (`neon.ts`) is resolved from. Defaults to the process cwd. */
	cwd?: string;
	/** The effective `--context-file`; its directory is the project directory. */
	contextFile?: string;
	/** The CLI config directory; its deployment cache is shared with `deploy` and `plan`. */
	configDir?: string;
	/** Global `--color` flag; `false` forces the plain-text diff. */
	color?: boolean;
	env?: string;
}): Promise<{ branchId: string; policyFailure?: string } | null> => {
	loadEnvFileIfGiven(props.env);
	let config: Config;
	let configPath: string;
	try {
		({ config, resolvedPath: configPath } = await loadProjectConfig({
			...(props.cwd ? { cwd: props.cwd } : {}),
			...(props.contextFile ? { contextFile: props.contextFile } : {}),
		}));
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/Could not find a Neon config file/i.test(message)) return null;
		throw err;
	}

	const unset = unpreparedVariables(config, props);
	const leavesOutFunctions = unset.fromBranch.length + unset.own.length > 0;
	const howToDeploy =
		unset.fromBranch.length === 0
			? `set the variables and run \`${getCliName()} deploy\`, with \`--env <file>\` if they are in a file`
			: `run \`${getCliName()} deploy --env <file>\` with the file that \`${getCliName()} env pull\` writes. It has the variables of the branch. Set your own there or in the environment`;
	const warnFunctionsLeftOut = (branchName: string) => {
		if (!leavesOutFunctions) return;
		const { fromBranch, own } = unset;
		const reasons = [
			...(fromBranch.length > 0
				? [
						`they need ${fromBranch.join(", ")}, which didn't exist before the branch`,
					]
				: []),
			...(own.length > 0
				? [`these variables are unset: ${own.join(", ")}`]
				: []),
		];
		log.warning(
			"The Functions in neon.ts (%s) and their triggers were not deployed to branch %s, because %s. To deploy them, %s. Functions inherited from the parent branch keep running with the parent's variables.",
			Object.keys(authoredFunctions(config)).join(", "),
			branchName,
			reasons.join(", and "),
			howToDeploy,
		);
	};

	try {
		const cache = functionCache(props);
		const { branchId, branchName, result } = await createBranchFromPolicy(
			leavesOutFunctions ? withoutFunctions(config) : config,
			{
				projectId: props.projectId,
				branchName: props.branchName,
				...(props.apiKey ? { apiKey: props.apiKey } : {}),
				...(props.apiHost ? { apiHost: props.apiHost } : {}),
				...(props.runtimeApi ? { api: props.runtimeApi } : {}),
				...cache,
				bundleFunction: neonctlBundler({
					configPath,
					contextFile: props.contextFile,
					envFile: props.env,
					...cache,
				}),
				onWaitForFunctionBuilds: logWaitForFunctionBuilds,
			},
		);
		log.info(
			"Created branch %s (%s) from neon.ts policy.",
			branchName,
			branchId,
		);
		logPolicyResult(result, { color: props.color !== false });
		warnFunctionsLeftOut(branchName);
		await warnDeprecatedPreviewOnCreate(config, {
			projectId: props.projectId,
			branchId,
			branchName,
			...(props.apiKey ? { apiKey: props.apiKey } : {}),
			...(props.apiHost ? { apiHost: props.apiHost } : {}),
			...(props.runtimeApi ? { runtimeApi: props.runtimeApi } : {}),
		});
		return { branchId };
	} catch (err) {
		// The branch exists but its policy didn't fully apply. Hand the id back so checkout
		// pins it and reports the failure with the remediation, rather than aborting with an
		// unpinned context and a branch the next `checkout` would silently accept as-is.
		if (isPartialBranchCreateError(err)) {
			log.info(
				"Created branch %s (%s) from neon.ts policy.",
				err.branchName,
				err.branchId,
			);
			warnFunctionsLeftOut(err.branchName);
			await warnDeprecatedPreviewOnCreate(config, {
				projectId: props.projectId,
				branchId: err.branchId,
				branchName: err.branchName,
				...(props.apiKey ? { apiKey: props.apiKey } : {}),
				...(props.apiHost ? { apiHost: props.apiHost } : {}),
				...(props.runtimeApi ? { runtimeApi: props.runtimeApi } : {}),
			});
			return { branchId: err.branchId, policyFailure: err.reason };
		}
		throw err;
	}
};
