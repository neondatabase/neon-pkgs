import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
	type BranchTarget,
	type LoadedConfig,
	type NeonApi,
	resolveEnvFiles,
} from "@neon/config";
import { NEON_ENV_VAR_KEYS } from "@neon-internals/env-core/env";
import {
	type CredentialOutcome,
	withEnvFile,
} from "@neon-internals/env-core/reuse-secrets";
import chalk from "chalk";
import type yargs from "yargs";
import { isClaimableEnvTarget } from "../claimable/state.js";
import { currentContextFile, ensureGitignored } from "../context.js";
import {
	type BranchDataApi,
	dataApiDatabase,
	dropClaimableUnsupported,
	loadNeonConfig,
	type ResolvedNeonEnvVars,
	resolveNeonEnvVars,
} from "../dev/env.js";
import {
	mergeEnvFile,
	readEnvFile,
	resolveEnvFilePath,
	resolveEnvFileTargets,
} from "../env_file.js";
import {
	ENV_PULL_KEY_HELP,
	ENV_PULL_SERVICES,
	type EnvPullKey,
	envKeysForSelection,
	envPullFlagValue,
	isLegacyFunctionBaseUrlKey,
	ownedEnvServiceKeys,
	parseEnvPullKeys,
} from "../env_services.js";
import { log } from "../log.js";
import {
	deprecatedServiceMessage,
	type NeonService,
	parseServices,
	servicesFlagValue,
	servicesOption,
} from "../neon_services.js";
import type { BranchScopeProps } from "../types.js";
import { warnAiGateway } from "../utils/ai_gateway_notice.js";
import { commandLine, type FlagPairs, getCliName } from "../utils/cli_name.js";
import {
	fillSingleProject,
	type ResolvedBranchRef,
	resolveBranchRef,
} from "../utils/enrichers.js";
import {
	displayPath,
	formatPulledEnv,
	pulledBranch,
	staleStorageWarning,
} from "./env_output.js";

export type EnvPullProps = BranchScopeProps & {
	/** Target dotenv file, relative to cwd. Defaults to {@link resolveEnvFilePath}'s choice in the project directory. */
	file?: string;
	/** Working directory to resolve neon.ts / write the .env file in. Defaults to cwd (tests). */
	cwd?: string;
	/** Injected NeonApi adapter (tests). Production builds it from credentials. */
	runtimeApi?: NeonApi;
	/**
	 * Pull only these services' env vars, ignoring any `neon.ts` (`--service`). The pull is
	 * then scoped in both directions: it writes only these services' vars, and prunes only
	 * within them.
	 */
	services?: readonly NeonService[];
	/**
	 * Members of `services` to pull only when the branch already has them. `init` names the
	 * services its new neon.ts declares here, since `deploy` has not provisioned them yet.
	 */
	optionalServices?: readonly NeonService[];
	/**
	 * Pull exactly these OS-level env vars (`--env`). Combined with `services` as a union:
	 * complete service bundles plus these individual keys.
	 */
	envKeys?: readonly EnvPullKey[];
	/**
	 * Explicit neon.ts path. `claim create --config` forwards this so the bundled
	 * pull uses the same policy that was registered, not a different file found
	 * by walking cwd.
	 */
	config?: string;
	/** `--profile`, which the commands printed for the user repeat. */
	profile?: string;
	/** Role for `DATABASE_URL` / `DATABASE_URL_UNPOOLED` (`--role-name`). Omit to auto-pick. */
	roleName?: string;
	/**
	 * CLI config directory. Claimable env resolve looks up the assertion file
	 * here; `.neon` is identifiers only.
	 */
	configDir?: string;
};

export const command = "env";
export const describe = "Manage a branch's Neon env variables locally";

/**
 * Shown (to stderr) when `link` / `checkout` skip the bundled env pull because the user passed
 * `--no-env-pull`. Names the two ways to get the branch's vars without an on-disk file written
 * eagerly: an explicit `neonctl env pull`, or runtime injection via `neon-env run`.
 */
export const ENV_PULL_SKIPPED_HINT =
	`Skipped env pull (--no-env-pull). Run \`${getCliName()} env pull\` to write this branch’s env vars ` +
	"(DATABASE_URL, …) into a local .env, or inject them at runtime with `neon-env run -- <your dev command>`.";
export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 env <sub-command> [options]")
		.options({
			"project-id": {
				describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
				type: "string",
			},
			branch: { describe: "Branch ID or name", type: "string" },
		})
		.middleware(fillSingleProject as any)
		.command(
			"pull",
			"Write the branch's Neon env variables to a local .env file",
			(yargs) =>
				yargs
					.usage("$0 env pull [options]")
					.options({
						file: {
							describe:
								"Target .env file to write, relative to cwd. Defaults to every " +
								"envFiles entry in neon.ts, else an existing .env, else an existing " +
								".env.local, in the project directory (next to .neon, or cwd without " +
								"one); with neither, .env in a Nuxt app and .env.local otherwise. " +
								"Only Neon variables are updated; other lines are preserved.",
							type: "string",
						},
						service: servicesOption({
							key: "service",
							allowed: ENV_PULL_SERVICES,
							describe: "Pull only these services' variables",
							also:
								"Overrides neon.ts, and prunes only within the services you name. " +
								"Combines with --env as a union.",
						}),
						env: {
							alias: "e",
							describe:
								`Pull only these individual variables: ${ENV_PULL_KEY_HELP}. ` +
								"Repeat the flag or comma-separate. Overrides neon.ts. Combines " +
								"with --service as a union; it never narrows a service bundle.",
							type: "array",
							string: true,
						},
						config: {
							describe:
								"Path to a neon.ts policy (defaults to the neon.ts next to .neon, or in cwd without one)",
							type: "string",
						},
						"role-name": {
							describe:
								"Role for DATABASE_URL and DATABASE_URL_UNPOOLED. Defaults to the only role, else neondb_owner, else the only role besides the Data API and Neon Auth roles",
							type: "string",
							requiresArg: true,
						},
					})
					.epilogue(
						[
							"",
							"What gets pulled, in precedence order:",
							"  1. --service / --env, when given — their union, ignoring neon.ts.",
							"  2. neon.ts, when the project directory (next to .neon, or cwd",
							"     without one) has one. Auth, Data API, Realtime, and AI Gateway",
							"     variables already in the file are refreshed while the branch",
							"     has the service, unless neon.ts sets it to false.",
							"  3. Otherwise everything the branch has, plus the AI Gateway —",
							"     which pulls the default AI Gateway credential. Object Storage is",
							"     left out when the file has your own AWS setup: AWS_PROFILE, an",
							"     AWS_ENDPOINT_URL_S3 that is not Neon's, or a key AWS issued.",
							"",
							"On an unclaimed Claimable Neon project, neon.ts is still the source",
							"of truth when it only declares Postgres, Auth, the Data API, and",
							"Realtime. A neon.ts that declares AI Gateway, Functions, or Object",
							"Storage fails: those cannot be used until the project is claimed.",
							"Without a neon.ts, a bare pull writes provisioned Postgres, Auth,",
							"Data API, and Realtime. Naming unsupported services with --service /",
							"--env warns and writes nothing for them.",
							"",
							"When neon.ts declares a service the branch does not have yet, the",
							"pull writes the rest and names what `deploy` still has to provision.",
							"",
							"envFiles in neon.ts lists the files to write, relative to neon.ts,",
							'for example `envFiles: ["apps/web/.env.local", "apps/api/.env.local"]`,',
							"or a function of the branch that returns the list, such as",
							'`envFiles: (branch) => branch.isProtected ? ["apps/web/.env.local"]',
							'  : ["apps/web/.env.local", "packages/database/.env"]`.',
							"env pull without --file, --service, or --env, and the pull in link /",
							"checkout / deploy, write the same variables to each of them, except",
							"those of a service neon.ts leaves out, which stay where they are. A file",
							"the list leaves out keeps what an earlier pull wrote: when the app's",
							"framework loads it after a listed file (Next.js loads .env.local over",
							".env), its old values win, so delete it or list it.",
							"",
							"The pull bundled into link / checkout / config apply follows 2 and 3,",
							"with the AI Gateway only when the file already has its variables. It",
							"leaves Object Storage out when the file holds AWS_* keys that are not",
							"Neon's, so it never overwrites them.",
						].join("\n"),
					)
					.example(
						"$0 env pull",
						"Write the linked branch's Neon vars into the project's .env or .env.local",
					)
					.example(
						"$0 env pull --branch preview --file .env.preview",
						"Pull a specific branch into a specific file",
					)
					.example(
						"$0 env pull -s ai-gateway -s postgres",
						"Pull only the AI Gateway and Postgres variables",
					)
					.example(
						"$0 env pull -e DATABASE_URL",
						"Pull only the pooled Postgres connection string",
					)
					.example(
						"$0 env pull -s auth -e DATABASE_URL",
						"Pull all Auth variables plus DATABASE_URL",
					)
					.example(
						"$0 env pull -s functions",
						'Pull NEON_BRANCH_ID and NEON_FUNCTION_HOST_SUFFIX, which functionBaseUrl("<slug>") from @neon/env reads',
					)
					.example(
						"$0 env pull --role-name app_owner",
						"Connect DATABASE_URL as app_owner on a branch with several roles",
					)
					.strict(),
			async (args) => {
				if (args.roleName === "") {
					throw new Error(
						"--role-name cannot be empty. Omit the flag to auto-pick the role.",
					);
				}
				const rawServices = servicesFlagValue(args.service);
				const rawEnvKeys = envPullFlagValue(args.env);
				const services = rawServices
					? parseServices(rawServices, {
							allowed: ENV_PULL_SERVICES,
							flag: "--service",
							onDeprecated: (used, canonical) =>
								log.warning(
									deprecatedServiceMessage(used, canonical),
								),
						})
					: undefined;
				const envKeys = rawEnvKeys
					? parseEnvPullKeys(rawEnvKeys, "--env")
					: undefined;
				// Explicit `env pull` names the branch it read from in its summary, so "pulled env
				// from the wrong branch" is visible. The bundled auto-pull (link / checkout / apply)
				// doesn't — those already report the branch they pinned/applied to.
				//
				// It also implies the AI Gateway when there is no neon.ts, so a bare `env pull`
				// really does write everything the branch can give you. The bundled auto-pull does
				// not: minting a credential for a service the user never named is not something a
				// side effect of `link` / `checkout` / `apply` should do.
				await pull(
					{
						...(args as any),
						...(services ? { services } : {}),
						...(envKeys ? { envKeys } : {}),
					},
					{
						announce: true,
						implyAiGateway:
							rawServices === undefined &&
							rawEnvKeys === undefined,
					},
				);
			},
		);

export const handler = (args: yargs.Argv) => args;

/** Every OS-level env var name `@neon/env` can emit, used only for reporting. */
const NEON_VAR_NAMES = Object.values(NEON_ENV_VAR_KEYS).flatMap((group) =>
	Object.values(group),
);

/**
 * The Neon env vars `env pull` *owns*, so it removes any that the branch no longer has when
 * it reconciles the local `.env` (see {@link pull}). Scoped to the unambiguously Neon-named
 * vars — the `NEON_*` aliases plus `DATABASE_URL[_UNPOOLED]` — so switching a working
 * directory to a project/branch without Auth / the Data API / Realtime drops the now-stale
 * `NEON_AUTH_*` / `NEON_DATA_API_*` / `NEON_REALTIME_*` lines instead of leaving credentials for features that
 * aren't enabled.
 *
 * Deliberately **excludes** the storage vars Neon projects onto third-party SDK names
 * (`AWS_*`): those collide with credentials a user may set by hand, so `env pull` prunes them
 * only when they address another branch's Neon storage (see {@link STALE_STORAGE_KEYS}).
 * The AI Gateway is emitted solely under its Neon-branded vars (`NEON_AI_GATEWAY_*`), which
 * are owned and pruned.
 */
const NEON_OWNED_ENV_KEYS: readonly EnvPullKey[] = [
	...Object.values(NEON_ENV_VAR_KEYS.postgres),
	NEON_ENV_VAR_KEYS.branch.id,
	NEON_ENV_VAR_KEYS.branch.functionHostSuffix,
	...Object.values(NEON_ENV_VAR_KEYS.auth),
	...Object.values(NEON_ENV_VAR_KEYS.dataApi),
	...Object.values(NEON_ENV_VAR_KEYS.realtime),
	...Object.values(NEON_ENV_VAR_KEYS.aiGateway),
];

/** One dotenv file a pull wrote. */
export type EnvFileWrite = {
	file: string;
	/** Neon-owned keys removed from the file because the branch no longer has them. */
	removed: string[];
	/**
	 * The file held another branch's Neon Object Storage credentials and this pull
	 * resolved none, so they were removed. `noBuckets` is the bucket read behind it.
	 */
	staleStorage?: StaleStorage;
};

export type PullOutcome =
	| {
			status: "written";
			/** Keys written to at least one of {@link files}. */
			written: string[];
			files: EnvFileWrite[];
			/**
			 * What happened to the branch credential, when the branch has object storage or the
			 * AI Gateway. Absent otherwise — nothing else is credential-backed.
			 */
			credential?: CredentialOutcome;
			/** Marks an incomplete implicit resolve without hiding an explicit selection failure. */
			skipped?: readonly NeonService[];
			/** Services the branch has that a bundled pull left out to keep the file's own keys. */
			withheld?: readonly NeonService[];
			/** neon.ts resources the branch lacks, whose env vars were not pulled. */
			undeployed?: readonly string[];
	  }
	| { status: "empty" };

export type StaleStorage = {
	/** The branch the removed `AWS_ENDPOINT_URL_S3` addressed. */
	branchId: string;
	removed: string[];
	noBuckets?: ResolvedNeonEnvVars["noBuckets"];
};

/**
 * The storage lines a pull removes when they address another branch. `AWS_REGION` stays: a
 * region names no branch, and other AWS SDK clients in the app may read it.
 */
const STALE_STORAGE_KEYS: readonly string[] = [
	NEON_ENV_VAR_KEYS.storage.accessKeyId,
	NEON_ENV_VAR_KEYS.storage.secretAccessKey,
	NEON_ENV_VAR_KEYS.storage.endpoint,
];

export const pull = async (
	props: EnvPullProps,
	opts: {
		/** Names the branch in the summary; for callers that don't report it themselves. */
		announce?: boolean;
		implyAiGateway?: boolean;
		/** Bundled into `link` / `checkout`; see {@link implicitSecretServices}. */
		bundled?: boolean;
		/** Skips the branch lookup when the caller resolved this same branch already. */
		branch?: ResolvedBranchRef;
	} = {},
): Promise<PullOutcome> => {
	const cwd = props.cwd ?? process.cwd();
	const claimable = isClaimableEnvTarget({
		apiHost: props.apiHost,
		contextFile: props.contextFile,
		configDir: props.configDir ?? "",
	});
	const dropped =
		claimable &&
		(props.services !== undefined || props.envKeys !== undefined)
			? dropClaimableUnsupported(
					props.services ?? [],
					props.envKeys ?? [],
				)
			: null;
	const selectionServices = dropped
		? dropped.services
		: (props.services ?? []);
	const selectionEnvKeys = dropped ? dropped.envKeys : (props.envKeys ?? []);
	const selectedKeys =
		props.services !== undefined || props.envKeys !== undefined
			? envKeysForSelection(selectionServices, selectionEnvKeys)
			: undefined;
	const branch = opts.branch ?? (await resolveBranchRef(props));
	const namedBranch = opts.announce ? branch : undefined;
	const branchId = branch.branchId;

	// Resolve and check every target file before anything is minted. `--service` / `--env`
	// ignore neon.ts, `envFiles` included, and `--file` names the only file to write.
	const location = { cwd, contextFile: props.contextFile };
	const policy =
		selectedKeys === undefined
			? await loadNeonConfig({
					...location,
					...(props.config ? { config: props.config } : {}),
					omitUnsetFunctionEnv: true,
				})
			: undefined;
	const { files: targetFiles, root: listedFrom } = resolveEnvFileTargets(
		location,
		props.file,
		props.file === undefined && policy
			? await listedEnvFiles(
					props,
					policy,
					branch,
					opts.branch !== undefined,
				)
			: undefined,
	);
	const targets = targetFiles.map((file) => {
		const existed = existsSync(file);
		return { file, existed, env: existed ? readEnvFile(file) : {} };
	});
	const existingEnv = layerTargetEnvs(
		targets.map((target) => target.env),
		branchId,
	);

	// Reuse `neon dev`'s tiered resolver (neon.ts policy -> plan gate -> fetchEnv, else
	// pullConfig -> fetchEnv). Unlike dev, an unresolved context or failure is surfaced —
	// `env pull` is an explicit action, so it should error rather than write nothing.
	const {
		vars,
		unreportedAuth,
		credential,
		skipped,
		withheld,
		undeployed,
		noBuckets,
		omitted,
	} = await resolveNeonEnvVars({
		...location,
		projectId: props.projectId,
		branchId,
		env: withEnvFile(process.env, existingEnv),
		envFiles: [...targets.map((target) => target.env), process.env],
		...(policy !== undefined ? { policy: policy?.config ?? null } : {}),
		...(props.services !== undefined ? { services: props.services } : {}),
		...(props.optionalServices !== undefined
			? { optionalServices: props.optionalServices }
			: {}),
		secretServices: implicitSecretServices(existingEnv, opts),
		keysInUse: NEON_OWNED_ENV_KEYS.filter((key) =>
			targets.some((target) => target.env[key] !== undefined),
		),
		savedDataApiUrls: targets.flatMap(
			(target) => target.env[NEON_ENV_VAR_KEYS.dataApi.url] ?? [],
		),
		...(props.envKeys !== undefined ? { envKeys: props.envKeys } : {}),
		...(opts.implyAiGateway ? { implyAiGateway: true } : {}),
		skipUndeployed: true,
		omitUnsetFunctionEnv: true,
		...(claimable ? { claimable: true } : {}),
		...(props.config ? { config: props.config } : {}),
		...(props.roleName ? { roleName: props.roleName } : {}),
		...(props.apiKey ? { apiKey: props.apiKey } : {}),
		...(props.apiHost ? { apiHost: props.apiHost } : {}),
		...(props.runtimeApi ? { api: props.runtimeApi } : {}),
	});

	const neonVars = pickSelectedVars(pickNeonVars(vars), selectedKeys);
	if (Object.keys(neonVars).length === 0) {
		const skippedUnsupportedOnly =
			dropped !== null &&
			dropped.services.length === 0 &&
			dropped.envKeys.length === 0 &&
			dropped.skipped.length > 0;
		if (!skippedUnsupportedOnly) {
			log.info(
				`No Neon env variables to pull from ${namedBranch ? pulledBranch(namedBranch) : "this branch"}: ` +
					"no DATABASE_URL or enabled Auth / Data API.",
			);
		}
		return { status: "empty" };
	}

	const storageUnresolved =
		noBuckets !== undefined ||
		(undeployed ?? []).some((id) => id.startsWith("bucket:"));

	const authUrlKey = NEON_ENV_VAR_KEYS.auth.baseUrl;
	const savedAuthUrls =
		unreportedAuth &&
		authUrlsFor(
			targets.map((target) => target.env),
			unreportedAuth.jwksUrl,
		);

	// Reconcile rather than blindly merge: write the branch's current Neon vars and prune any
	// Neon-owned vars the branch no longer has (e.g. NEON_AUTH_* / NEON_DATA_API_* carried over
	// from a previous project/branch). Non-Neon lines are always preserved.
	const written = new Set<string>();
	const files = targets.map((target, index): EnvFileWrite => {
		// Another branch's storage credentials would send the app's writes to that branch's
		// buckets, so they go when this pull resolves no storage of its own.
		const staleStorageBranch = storageUnresolved
			? otherBranchStorage(target.env, neonVars, branchId)
			: undefined;
		const dataApiKey = NEON_ENV_VAR_KEYS.dataApi.url;
		const dataApiUrl =
			omitted?.dataApi &&
			dataApiUrlFor(target.env[dataApiKey], omitted.dataApi);
		const fileVars = Object.fromEntries(
			Object.entries({
				...neonVars,
				...(savedAuthUrls
					? { [authUrlKey]: savedAuthUrls[index] ?? "" }
					: {}),
				...(dataApiUrl ? { [dataApiKey]: dataApiUrl } : {}),
			}).filter(
				([key]) =>
					target.env[key] !== undefined ||
					!omitted?.keys.includes(key),
			),
		);
		for (const key of Object.keys(fileVars)) written.add(key);
		const { removed } = mergeEnvFile(target.file, fileVars, {
			managedKeys: [
				...managedKeysFor(
					selectedKeys,
					unreachedButCurrent(skipped, target.env, branchId),
					target.env,
					props.services !== undefined
						? selectionServices
						: undefined,
				),
				...(staleStorageBranch ? STALE_STORAGE_KEYS : []),
			],
		});
		// A dotenv file *we* create holds live branch credentials (DATABASE_URL, Auth keys,
		// service tokens), so ignore it the same way the `.neon` context file is — otherwise a
		// fresh repo is one `git add -A` away from committing them. Only on creation: re-adding
		// the entry on every pull would fight a user who deliberately un-ignored a file they
		// want to commit.
		if (!target.existed) ensureGitignored(target.file, listedFrom);
		const isStaleKey = (key: string): boolean =>
			staleStorageBranch !== undefined &&
			STALE_STORAGE_KEYS.includes(key);
		return {
			file: target.file,
			removed: removed.filter((key) => !isStaleKey(key)),
			...(staleStorageBranch
				? {
						staleStorage: {
							branchId: staleStorageBranch,
							removed: removed.filter(isStaleKey),
							...(noBuckets ? { noBuckets } : {}),
						},
					}
				: {}),
		};
	});
	const outcome: Extract<PullOutcome, { status: "written" }> = {
		status: "written",
		written: [...written],
		files,
		...(credential && credential.keys.length > 0 ? { credential } : {}),
		...(skipped && skipped.length > 0 ? { skipped } : {}),
		...(withheld && withheld.length > 0 ? { withheld } : {}),
		...(undeployed && undeployed.length > 0 ? { undeployed } : {}),
	};
	// stderr, like the log lines it replaces: commands that bundle a pull (`config apply -o json`,
	// `claim create -o yaml`) print machine-readable output on stdout.
	const displayBase = listedFrom ?? cwd;
	const branchFlags: FlagPairs = [
		["--project-id", props.projectId],
		["--branch", branchId],
	];
	// From cwd, a pull without flags finds the linked branch and this file, unless --file or
	// --context-file named others.
	const [target] = targetFiles;
	const isFoundFromCwd = target === resolveEnvFilePath({ cwd });
	const isLinkedFromCwd =
		!props.contextFile ||
		resolve(cwd, props.contextFile) === currentContextFile(cwd);
	process.stderr.write(
		formatPulledEnv(
			outcome,
			displayBase,
			namedBranch,
			commandLine("env pull -s object-storage", [
				...(opts.bundled && isLinkedFromCwd ? [] : branchFlags),
				["--file", isFoundFromCwd ? undefined : relative(cwd, target)],
				["--profile", props.profile],
			]),
		),
	);
	const retry = commandLine("env pull", [
		...branchFlags,
		["--file", props.file],
	]);
	for (const { file, staleStorage } of files) {
		if (staleStorage === undefined) continue;
		log.warning(
			"%s",
			staleStorageWarning(staleStorage, {
				branchId,
				file: displayPath(file, displayBase),
				retry,
			}),
		);
	}

	// When the branch has the AI Gateway enabled, the pulled credentials always work, but
	// serving needs AI Gateway credits and the model set can be reduced — surface that as a
	// courtesy notice (best-effort; never fails the pull). The freshly pulled token lets us
	// probe the branch's own /v1/models, which reports both.
	const gatewayBaseUrl = neonVars.NEON_AI_GATEWAY_BASE_URL;
	const gatewayToken = neonVars.NEON_AI_GATEWAY_TOKEN;
	if (gatewayBaseUrl && gatewayToken) {
		await warnAiGateway({
			projectId: props.projectId,
			branchId,
			gateway: { baseUrl: gatewayBaseUrl, token: gatewayToken },
		});
	}

	return outcome;
};

/**
 * The neon.ts `envFiles` entries for the pulled branch, or `undefined` when it has none.
 * The function form reads the branch's listing facts (`isDefault`, …), which the id-only
 * ref `link` and `checkout` pass does not carry, so only then is the branch looked up.
 */
export const listedEnvFiles = async (
	props: Pick<EnvPullProps, "apiClient" | "projectId">,
	policy: LoadedConfig,
	branch: ResolvedBranchRef,
	passedRef: boolean,
): Promise<{ entries: readonly string[]; neonTs: string } | undefined> => {
	const ref =
		passedRef &&
		typeof policy.config.envFiles === "function" &&
		branch.isDefault === undefined
			? await resolveBranchRef({
					apiClient: props.apiClient,
					projectId: props.projectId,
					branch: branch.branchId,
				})
			: branch;
	const target: BranchTarget = {
		name: ref.branchName,
		id: ref.branchId,
		exists: true,
		...(ref.isDefault !== undefined ? { isDefault: ref.isDefault } : {}),
		...(ref.isProtected !== undefined
			? { isProtected: ref.isProtected }
			: {}),
		...(ref.parentId ? { parentId: ref.parentId } : {}),
		...(ref.expiresAt ? { expiresAt: ref.expiresAt } : {}),
	};
	const entries = resolveEnvFiles(policy.config, target);
	return entries && { entries, neonTs: policy.resolvedPath };
};

/**
 * The target files' current contents, layered so the first listed file wins. It sits on
 * top of `process.env` as the resolver's env source, which keeps the credentials on disk. The
 * storage key pair comes from one file: Neon can fail to show a key's secret, and then the
 * secret of another file would be written out next to it. A pair addressing `branchId`'s
 * storage wins, so a file holding another branch's pair does not hide it from reuse.
 */
const layerTargetEnvs = (
	envs: readonly Record<string, string>[],
	branchId: string,
): Record<string, string> => {
	const layered: Record<string, string> = Object.assign(
		{},
		...[...envs].reverse(),
	);
	const { accessKeyId, secretAccessKey, endpoint } =
		NEON_ENV_VAR_KEYS.storage;
	const holding = envs.filter((env) => (env[accessKeyId] ?? "") !== "");
	const pairFrom =
		holding.find(
			(env) => neonStorageBranch(env[endpoint] ?? "") === branchId,
		) ??
		holding.find((env) => isNeonStorageEndpoint(env[endpoint] ?? "")) ??
		holding[0];
	if (pairFrom === undefined) return layered;
	for (const key of [accessKeyId, secretAccessKey]) {
		const value = pairFrom[key];
		if (value === undefined) delete layered[key];
		else layered[key] = value;
	}
	return layered;
};

/**
 * The Auth URL to write to each file when the API reports none: a saved one that the live JWKS
 * URL belongs to, else the file's own, unless it belongs to another JWKS URL that was saved.
 */
const authUrlsFor = (
	envs: readonly Record<string, string>[],
	liveJwksUrl: string,
): (string | undefined)[] | undefined => {
	const { baseUrl, jwksUrl } = NEON_ENV_VAR_KEYS.auth;
	const urls = envs.map((env) => env[baseUrl] || undefined);
	if (urls.every((url) => url === undefined)) return undefined;
	const isUnder = (jwks: string | undefined, url: string): boolean =>
		["/.well-known/jwks.json", "/jwks.json"].some(
			(path) => jwks === url.replace(/\/$/, "") + path,
		);
	const live = urls.find((url) => url && isUnder(liveJwksUrl, url));
	if (live) return urls.map(() => live);
	const others = urls.filter(
		(url, index) => url && isUnder(envs[index]?.[jwksUrl], url),
	);
	return urls.map((url) => (others.includes(url) ? undefined : url));
};

/**
 * The Data API of the database that the saved URL names, since another database's would send
 * the app's writes there. An empty value gets that of the default database. A file without the
 * variable stays without it, and a value that names no database (`${OTHER_VAR}`) stays.
 */
const dataApiUrlFor = (
	saved: string | undefined,
	{ urls, defaultDatabase }: BranchDataApi,
): string | undefined => {
	if (saved === undefined) return undefined;
	const database = saved === "" ? defaultDatabase : dataApiDatabase(saved);
	return database === undefined ? saved : urls.get(database);
};

/**
 * The credential-backed services a pull without a neon.ts may resolve for this file. Object
 * storage is left out when the file has the user's own AWS setup (AWS, R2, MinIO), which
 * writing would overwrite. Access keys with neither an endpoint nor AWS's own id prefix can
 * be placeholders copied from an example file, so only a bundled pull leaves those alone.
 * A bundled pull includes the AI Gateway only when the file already has its variables, since
 * nobody named it.
 */
const implicitSecretServices = (
	env: Record<string, string>,
	{
		bundled,
		implyAiGateway,
	}: { bundled?: boolean; implyAiGateway?: boolean },
): NeonService[] => {
	const { accessKeyId, secretAccessKey, endpoint } =
		NEON_ENV_VAR_KEYS.storage;
	// An empty placeholder (`AWS_ACCESS_KEY_ID=` in Laravel's default .env) holds nothing.
	const has = (key: string): boolean => (env[key] ?? "") !== "";
	const ownAwsSetup =
		!isNeonStorageEndpoint(env[endpoint] ?? "") &&
		(has(endpoint) ||
			has("AWS_PROFILE") ||
			/^A[KS]IA/.test(env[accessKeyId] ?? "") ||
			(bundled === true && (has(accessKeyId) || has(secretAccessKey))));
	const gateway = bundled
		? Object.values(NEON_ENV_VAR_KEYS.aiGateway).some(has)
		: implyAiGateway === true;
	return [
		...(ownAwsSetup ? [] : (["object-storage"] as const)),
		...(gateway ? (["ai-gateway"] as const) : []),
	];
};

/**
 * The branch id in `https://<branch id>.storage.<region host>`, the shape Neon's branch
 * storage API returns; `undefined` for any other endpoint.
 */
const neonStorageBranch = (endpoint: string): string | undefined => {
	if (!URL.canParse(endpoint)) return undefined;
	const [branch, service] = new URL(endpoint).hostname.split(".");
	return branch?.startsWith("br-") === true && service === "storage"
		? branch
		: undefined;
};

const isNeonStorageEndpoint = (endpoint: string): boolean =>
	neonStorageBranch(endpoint) !== undefined;

/** The other branch whose storage endpoint the file holds, when this pull wrote none. */
const otherBranchStorage = (
	existingEnv: NodeJS.Dict<string>,
	neonVars: Record<string, string>,
	branchId: string,
): string | undefined => {
	const endpointKey = NEON_ENV_VAR_KEYS.storage.endpoint;
	if (neonVars[endpointKey] !== undefined) return undefined;
	const owner = neonStorageBranch(existingEnv[endpointKey] ?? "");
	return owner !== undefined && owner !== branchId ? owner : undefined;
};

/** The keys in `env` that Neon sets for a branch and `neonVars`, resolved for `branchId`, lacks. */
export const staleBranchKeys = (
	env: NodeJS.Dict<string>,
	neonVars: Record<string, string>,
	branchId: string,
): string[] =>
	[
		...NEON_OWNED_ENV_KEYS,
		...Object.keys(env).filter(isLegacyFunctionBaseUrlKey),
		...(otherBranchStorage(env, neonVars, branchId)
			? STALE_STORAGE_KEYS
			: []),
	].filter((key) => env[key] !== undefined && neonVars[key] === undefined);

/**
 * Prevents scoped or unavailable services from pruning values they did not resolve. A pull
 * that covers functions also prunes the `NEON_FUNCTION_<SLUG>_BASE_URL` lines earlier
 * releases wrote, since nothing reads or refreshes them anymore.
 */
const managedKeysFor = (
	selectedKeys: readonly EnvPullKey[] | undefined,
	unreached: readonly NeonService[],
	existingEnv: Record<string, string>,
	services: readonly NeonService[] | undefined,
): string[] => {
	const functionsInScope =
		selectedKeys === undefined ||
		(services?.includes("functions") ?? false);
	const legacyFunctionKeys = functionsInScope
		? Object.keys(existingEnv).filter(isLegacyFunctionBaseUrlKey)
		: [];
	const owned = [
		...(selectedKeys
			? NEON_OWNED_ENV_KEYS.filter((key) => selectedKeys.includes(key))
			: NEON_OWNED_ENV_KEYS),
		...legacyFunctionKeys,
	];
	if (unreached.length === 0) return owned;
	const keep = new Set(ownedEnvServiceKeys(unreached));
	return owned.filter((key) => !keep.has(key));
};

/**
 * Endpoint failure is not evidence that existing values are stale; the gateway host check
 * avoids preserving credentials for a different branch. A token without a base URL may be
 * this branch's, so it stays.
 */
const unreachedButCurrent = (
	skipped: readonly NeonService[] | undefined,
	existingEnv: Record<string, string>,
	branchId: string,
): NeonService[] => {
	if (!skipped) return [];
	const keep: NeonService[] = [];
	if (skipped.includes("ai-gateway")) {
		const baseUrl = existingEnv[NEON_ENV_VAR_KEYS.aiGateway.baseUrl];
		if (!baseUrl || isBranchGatewayUrl(baseUrl, branchId)) {
			keep.push("ai-gateway");
		}
	}
	return keep;
};

/**
 * Whether a persisted `NEON_AI_GATEWAY_BASE_URL` addresses `branchId`'s gateway.
 *
 * Checks the parsed **hostname** against the shape `@neon/env` builds
 * (`<branchId>-api.ai.<host suffix>`), not the raw string: a prefix comparison is satisfied
 * by a URL whose userinfo carries the branch id (`https://<branchId>-api.ai.@other-host/`)
 * while the request actually goes elsewhere. An unparseable value is not this branch's
 * gateway either, which is an answer rather than a swallowed failure.
 */
const isBranchGatewayUrl = (baseUrl: string, branchId: string): boolean =>
	URL.canParse(baseUrl) &&
	new URL(baseUrl).hostname.startsWith(`${branchId}-api.ai.`);

/**
 * Narrow the resolved vars to the explicit service/key union. `fetchEnv` may resolve
 * supporting values that were not selected (the direct connection URI derives the AI Gateway
 * host, for example); those must not land in the target file.
 */
const pickSelectedVars = (
	vars: Record<string, string>,
	selectedKeys: readonly EnvPullKey[] | undefined,
): Record<string, string> => {
	if (!selectedKeys) return vars;
	const wanted = new Set<string>(selectedKeys);
	return Object.fromEntries(
		Object.entries(vars).filter(([key]) => wanted.has(key)),
	);
};

/**
 * Outcome of the env pull that `link` / `checkout` run automatically once a branch is pinned.
 * Adds the two non-`pull` cases: the user opted out (`--no-env-pull`), or the pull failed (and
 * was degraded to a warning so the pin still stands).
 */
export type AutoPullResult =
	| PullOutcome
	| { status: "skipped" }
	| { status: "failed"; message: string };

/**
 * Pull a freshly-pinned branch's Neon env vars into a local `.env`, bundled into `link` and
 * `checkout` so the branch-first loop is just *link + checkout* — `env pull` runs for you.
 *
 * On by default; `--no-env-pull` opts out (e.g. when env is injected at runtime via
 * `neon-env run` / `neon dev`, or to keep secrets out of the working tree). The pin is the
 * command's primary effect and has already succeeded by the time this runs, so a pull failure
 * degrades to a warning rather than failing the command.
 */
export const autoPullEnvAfterPin = async (
	props: EnvPullProps & { envPull: boolean },
	branch?: ResolvedBranchRef,
): Promise<AutoPullResult> => {
	if (!props.envPull) {
		log.info(chalk.dim(ENV_PULL_SKIPPED_HINT));
		return { status: "skipped" };
	}
	try {
		return await pull(props, {
			bundled: true,
			...(branch ? { branch } : {}),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log.warning(
			"Branch pinned, but pulling its Neon env vars failed: %s\n" +
				`Run \`${getCliName()} env pull\` once resolved (e.g. \`${getCliName()} deploy\` if a declared service ` +
				"is missing), or inject them at runtime with `neon-env run -- <your dev command>`.",
			message,
		);
		return { status: "failed", message };
	}
};

/**
 * Keep only the recognized Neon variables from the resolved set, so a stray inherited
 * value never lands in the user's `.env` file. (Today `resolveNeonEnvVars` only emits Neon
 * vars, but filtering keeps the contract explicit and future-proof.)
 */
const pickNeonVars = (vars: Record<string, string>): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(vars)) {
		if (NEON_VAR_NAMES.some((key) => key === name)) {
			out[name] = value;
		}
	}
	return out;
};
