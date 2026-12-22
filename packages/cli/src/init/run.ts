import { relative, resolve } from "node:path";
import { selectProfileName } from "../_shared/profiles.js";
import {
	type CommandAgentSetup,
	recordCommandSuccessExtras,
	takeCommandSuccessExtras,
} from "../analytics.js";
import { SignInTimeoutError } from "../auth.js";
import {
	authAudience,
	canSignInUnattended,
	signInGuidance,
	UNATTENDED_SIGN_IN_SECONDS,
} from "../auth_context.js";
import { DEFAULT_CLAIMABLE_ORIGIN } from "../claimable/api.js";
import { readLinkedClaimableCredentials } from "../claimable/state.js";
import { expiredSessionProfile } from "../commands/auth.js";
import { create as createClaimableProject } from "../commands/claim.js";
import {
	type ConfigInitProps,
	ConfigInstallFailed,
	initCmd,
} from "../commands/config.js";
import type { EnvPullProps, PullOutcome } from "../commands/env.js";
import { runLink } from "../commands/link.js";
import { defaultDir } from "../config.js";
import {
	CONFIG_INIT_SERVICES,
	parseConfigInitServices,
} from "../config_template.js";
import {
	contextBranch,
	neonConfigFilename,
	readContextFile,
} from "../context.js";
import { experimentalEnabled, getCliAgent } from "../env.js";
import { log } from "../log.js";
import { type AgentType, getAgentDisplayName } from "../mcp/agents.js";
import { CannotMintApiKeyError } from "../mcp/mint.js";
import { mcpInstallableAgents } from "../mcp/targets.js";
import { type NeonService, servicesFlagValue } from "../neon_services.js";
import {
	missingPluginsCommands,
	pluginsCommandProblemText,
	pluginsInstallableAgents,
	type UnusablePluginsCommand,
	unusablePluginsCommands,
} from "../plugins/targets.js";
import { hasNeonConfigFile } from "../project.js";
import { SKILLS_MIN_NODE, skillsNodeError } from "../skills/run.js";
import { skillsInstallableAgents } from "../skills/targets.js";
import type { CommonProps } from "../types.js";
import {
	commandLine,
	type FlagPairs,
	getCliName,
	quoteFlagValue,
} from "../utils/cli_name.js";
import {
	inferPackageManager,
	type PackageManager,
	resolvePackageManager,
} from "../utils/package_manager.js";
import {
	pullInitEnv as defaultPullInitEnv,
	type InitAuthOptions,
	resolveInitConfigApi,
	signInBeforeLink,
} from "./auth.js";
import {
	type BootstrapTemplate,
	findExperimentalTemplate,
} from "./bootstrap.js";
import { InitCancelled, raceSigint, restoreCursor } from "./cancelled.js";
import {
	configPlanFromResolution,
	INIT_CONFIG_SERVICES_CONFLICT,
	type InitEnvPull,
	initEnvPullAfterConfig,
	resolveInitConfigChoice,
} from "./choices.js";
import {
	agentsRowValue,
	configRowValue,
	formatInitDone,
	headingForKind,
	printInitBanner,
	printInitDone,
	printInitProgress,
	projectRowValue,
	shouldPrintInitBanner,
} from "./chrome.js";
import {
	AGENTS_NOT_INSTALLED,
	CANCELLED_BODY,
	CLAIMABLE_ACCOUNT_FLAGS,
	CLAIMABLE_ALREADY_LINKED,
	CLAIMABLE_MCP_API_KEY,
	CLAIMABLE_NO_LINK,
	claimableNext,
	claimableThenServicesNext,
	configInitNext,
	createAppNext,
	envPullFailedNext,
	existingConfigNext,
	expiredSessionWarning,
	installFailedNext,
	MCP_API_KEY_NEEDS_AUTH,
	MCP_SCOPED_NEEDS_PROJECT,
	type McpKeyFailure,
	mcpAfterLinkNext,
	mcpConfigLocationSkipped,
	mcpConfigLocationUnavailable,
	mcpKeyFailedNext,
	NO_AGENTS_FALLBACK_STATUS,
	namedAgentsUnavailable,
	newConfigNext,
	nonTtyLinkNeedsAuth,
	offlinePinNext,
	PROGRESS,
	PROJECT_PINNED_OFFLINE,
	signInStoppedNext,
	skillsNeedNodeNext,
	skippedLinkNext,
	toolingFailedNext,
	unattendedUnauthedNext,
} from "./copy.js";
import { detectInitEnvironment } from "./detect.js";
import {
	createInitFunnel,
	emitInitStart,
	finishInitFunnel,
	type InitFunnelAgentSetup,
	type InitFunnelErrorStep,
	type InitFunnelOutcome,
	initErrorCode,
	initStartProperties,
	recordInitError,
	recordInitExit,
} from "./funnel.js";
import {
	forgetInitFiles,
	holdsOnlyInitFiles,
	INIT_STEP_FILES,
	InitFileRecorder,
} from "./init_files.js";
import {
	type InitLinkInputs,
	type InitLinkProps,
	type RunLink,
	runAuthenticatedLink,
} from "./link.js";
import type {
	InitAgentSetupChoice,
	InitMcpAuthChoice,
	InitMcpConfigLocation,
	InitMode,
	InitProjectSetupChoice,
} from "./mode.js";
import {
	assertAgentSetupFlags,
	hasInitMcpFlags,
	inferInitAgentSetup,
	resolveInitMode,
} from "./mode.js";
import {
	assertNamedAgentTooling,
	FALLBACK_SKILLS_AGENTS,
	funnelAgentSetup,
	type InitToolingPlan,
	planInitToolingSteps,
	recommendedTooling,
	resolveNamedAgents,
	splitInitTooling,
	type ToolingStep,
} from "./plan.js";
import {
	runToolingSteps,
	type ToolingOperations,
	toolingStepCommandText,
} from "./tooling.js";
import {
	pickAgentSetupInteractively,
	pickCreateAppInteractively,
	pickInitAgentsInteractively,
	pickInitConfigInteractively,
	pickInitMcpAuthInteractively,
	pickInitMcpConfigLocationInteractively,
	pickInitModeInteractively,
	pickInitPackageManagerInteractively,
	pickInitProjectSetupInteractively,
	pickInitServicesInteractively,
	pickInitSkillsInteractively,
} from "./wizard.js";

export type InitConfigFn = (input: {
	cwd: string;
	services?: readonly string[];
	packageManager?: PackageManager;
	install: boolean;
	/**
	 * The linked project, passed only when init has credentials for it and reads its branch:
	 * to seed neon.ts from it (`fromBranch`), or when `data-api` is declared, so the
	 * scaffolded `dataApi` follows the branch's live auth provider instead of assuming Neon Auth.
	 */
	project?: { projectId: string; branch?: string; auth: InitAuthOptions };
	/** Write neon.ts from `project`'s branch, as `config init --from-branch` does. */
	fromBranch?: boolean;
}) => Promise<void>;

export type InitClaimFn = (input: {
	cwd: string;
	configDir: string;
	contextFile: string;
	output: "yaml" | "json" | "table";
	apiKey: string;
	profile?: string;
	regionId?: string;
	projectName?: string;
}) => Promise<void>;

export type InitProps = CommonProps & {
	yes?: boolean;
	agent?: string[];
	skill?: string[];
	configDir?: string;
	profile?: string;
	oauthHost?: string;
	clientId?: string;
	forceAuth?: boolean;
	allowUnsafeTls?: boolean;
	analytics?: boolean;
	data?: string;
	cwd?: string;
	link?: boolean;
	config?: boolean;
	services?: unknown;
	orgId?: string;
	projectId?: string;
	projectName?: string;
	regionId?: string;
	branch?: string;
	agentSetup?: boolean;
	claimable?: boolean;
	packageManager?: PackageManager;
	mcpConfigLocation?: InitMcpConfigLocation;
	mcpAuth?: InitMcpAuthChoice;
	mcpProjectScoped?: boolean;
	/** Overrides the plugins/skills/mcp install functions (tests). Production calls the real ones in-process — see `packages/cli/AGENTS.md`. */
	operations?: Partial<ToolingOperations>;
	pickMode?: () => Promise<InitMode>;
	pickAgentSetup?: () => Promise<InitAgentSetupChoice>;
	pickAgents?: (input: {
		available: readonly AgentType[];
		detected: readonly AgentType[];
		setup: "plugin" | "skills" | "mcp";
	}) => Promise<AgentType[] | undefined>;
	pickSkills?: () => Promise<string[]>;
	pickMcpConfigLocation?: () => Promise<InitMcpConfigLocation>;
	pickMcpAuth?: (input: {
		authenticated: boolean;
	}) => Promise<InitMcpAuthChoice>;
	pickProjectSetup?: () => Promise<InitProjectSetupChoice>;
	pickConfig?: () => Promise<boolean>;
	pickServices?: () => Promise<NeonService[]>;
	pickPackageManager?: () => Promise<PackageManager | undefined>;
	linkProject?: RunLink;
	/** How long `-y` waits for a sign-in it started for a coding agent (tests). */
	signInTimeoutSeconds?: number;
	createClaimable?: InitClaimFn;
	initConfig?: InitConfigFn;
	/** Overrides the trailing `env pull` (tests). Production calls the real one in-process. */
	envPull?: (props: EnvPullProps & InitAuthOptions) => Promise<PullOutcome>;
	detectProjectAgents?: (
		cwd: string,
	) => readonly AgentType[] | Promise<readonly AgentType[]>;
	detectInstalledAgents?: () => Promise<readonly AgentType[]>;
	detectAgent?: () => AgentType | null;
	hasLocalCredentials?: (configDir: string) => boolean;
	hasProjectPlugins?: (cwd: string) => Promise<boolean>;
	/** The running Node.js version (tests). Defaults to `process.version`. */
	nodeVersion?: string;
};

const isLinked = (contextFile: string): boolean => {
	const projectId = readContextFile(contextFile).projectId;
	return typeof projectId === "string" && projectId.length > 0;
};

const deferredLinkCommands = (
	props: InitProps,
	inputs: InitLinkInputs,
): {
	login: string;
	link: string;
	claimCreate: string;
	createApp: string;
	envPull: string;
	saveKey: string;
} => {
	const session: FlagPairs = [
		["--profile", props.profile],
		[
			"--config-dir",
			props.configDir === defaultDir ? undefined : props.configDir,
		],
	];
	const context: FlagPairs = [
		[
			"--context-file",
			props.contextFile === ".neon" ? undefined : props.contextFile,
		],
	];
	return {
		login: commandLine("login", session),
		link: commandLine("link", [
			["--org-id", inputs.orgId],
			["--project-id", inputs.projectId],
			["--project-name", inputs.projectName],
			["--region-id", inputs.regionId],
			["--branch", inputs.branch],
			...context,
			...session,
		]),
		// `claim create` refuses --profile.
		claimCreate: commandLine("claim create", [
			["--project-name", inputs.projectName],
			["--region-id", inputs.regionId],
			...context,
			session[1],
		]),
		createApp: commandLine("bootstrap . --template app", [
			...context,
			...session,
		]),
		envPull: commandLine("env pull", [...context, ...session]),
		// `--api-key -` refuses a terminal on stdin, so the key is piped in.
		saveKey: `echo "$KEY" | ${commandLine(
			`profile create ${quoteFlagValue(selectProfileName(props.profile))}`,
			[["--api-key", "-"], session[1]],
		)}`,
	};
};

/** The ways to authenticate, with init's `--profile` and `--config-dir` in each command. */
const initSignInGuidance = (
	props: InitProps,
	commands: { login: string; saveKey: string },
): string =>
	signInGuidance({
		cli: getCliName(),
		profile: selectProfileName(props.profile),
		explicitProfile: Boolean(
			props.profile?.trim() || process.env.NEON_PROFILE?.trim(),
		),
		audience: authAudience(),
		commands: { signIn: commands.login, saveKey: commands.saveKey },
	});

const expandTelemetryServices = (
	services: readonly NeonService[],
): NeonService[] => {
	if (services.includes("data-api") && !services.includes("auth")) {
		return CONFIG_INIT_SERVICES.filter(
			(service) => service === "auth" || services.includes(service),
		);
	}
	return [...services];
};

const extrasSetup = (
	setup: InitFunnelAgentSetup | null,
): CommandAgentSetup | undefined => {
	if (setup === null) {
		return undefined;
	}
	return setup;
};

const warnUnusablePluginCommands = (
	unusable: readonly UnusablePluginsCommand[],
	tooling: InitToolingPlan,
): void => {
	if (tooling.setup !== "skills-mcp" && tooling.setup !== "mixed") {
		return;
	}
	const routed = new Set([...tooling.skillsAgents, ...tooling.mcpAgents]);
	for (const row of unusable) {
		if (routed.has(row.agent)) {
			log.warning(
				'%s: "%s" %s, so its plugin cannot install. Installing Neon skills and MCP instead.',
				getAgentDisplayName(row.agent),
				row.command.name,
				pluginsCommandProblemText(row),
			);
		}
	}
};

const warnSkippedAgents = (
	missing: readonly UnusablePluginsCommand[],
): void => {
	for (const row of missing) {
		log.warning(
			'Skipping %s: "%s" was not found on PATH. To set it up anyway, pass --agent %s.',
			getAgentDisplayName(row.agent),
			row.command.name,
			row.agent,
		);
	}
};

const nonEmptyAgents = (
	ids: readonly AgentType[],
	fallback: boolean,
): [AgentType, ...AgentType[]] | undefined => {
	const [first, ...rest] = ids;
	if (first !== undefined) {
		return [first, ...rest];
	}
	if (fallback) {
		return FALLBACK_SKILLS_AGENTS;
	}
	return undefined;
};

const skillsTooling = (
	ids: readonly AgentType[],
	fallback: boolean,
): InitToolingPlan => {
	const agents = nonEmptyAgents(
		ids.filter((id) => skillsInstallableAgents().includes(id)),
		fallback,
	);
	if (agents === undefined) {
		return { setup: "skip" };
	}
	return { setup: "skills", agents };
};

const skillsMcpTooling = (
	skillsSelection: readonly AgentType[] | undefined,
	mcpSelection: readonly AgentType[] | undefined,
	mcpConfigLocation: InitMcpConfigLocation,
	fallback: boolean,
): InitToolingPlan => {
	// The fallback is for "no agents detected at all". An MCP-only agent leaves the
	// skills selection empty, and that must not pull in the fallback skills agents.
	const useFallback =
		fallback && skillsSelection?.length === 0 && mcpSelection?.length === 0;
	const selectedSkills = (
		useFallback ? FALLBACK_SKILLS_AGENTS : (skillsSelection ?? [])
	).filter((id) => skillsInstallableAgents().includes(id));
	const selectedMcp = (
		useFallback ? FALLBACK_SKILLS_AGENTS : (mcpSelection ?? [])
	).filter((id) => mcpInstallableAgents(mcpConfigLocation).includes(id));
	if (selectedMcp.length === 0) {
		return skillsTooling(selectedSkills, false);
	}
	return {
		setup: "skills-mcp",
		skillsAgents: selectedSkills,
		mcpAgents: selectedMcp,
	};
};

const validateMcpConfigLocationSupport = (
	ids: readonly AgentType[],
	location: "global" | "project",
): void => {
	const supported = new Set(mcpInstallableAgents(location));
	const unavailable = ids.filter((id) => !supported.has(id));
	if (unavailable.length === 0) {
		return;
	}
	if (unavailable.length < ids.length) {
		log.warning(mcpConfigLocationSkipped(unavailable, location));
		return;
	}
	throw new Error(mcpConfigLocationUnavailable(unavailable, location));
};

const pickOrDetectAgents = async (input: {
	named: readonly AgentType[];
	available: readonly AgentType[];
	detected: readonly AgentType[];
	pickAgents?: InitProps["pickAgents"];
	/** What the picker preselects when it differs from what `-y` would install. */
	preselected?: readonly AgentType[];
	unusableCommands?: readonly UnusablePluginsCommand[];
	interactive: boolean;
	setup: "plugin" | "skills" | "mcp";
}): Promise<AgentType[] | undefined> => {
	if (input.named.length > 0) {
		const selected = input.named.filter((id) =>
			input.available.includes(id),
		);
		const dropped = input.named.filter(
			(id) => !input.available.includes(id),
		);
		if (dropped.length > 0) {
			throw new Error(namedAgentsUnavailable(dropped));
		}
		return selected;
	}
	const detected = input.detected.filter((id) =>
		input.available.includes(id),
	);
	const preselected = (input.preselected ?? input.detected).filter((id) =>
		input.available.includes(id),
	);
	if (input.pickAgents !== undefined) {
		return input.pickAgents({
			available: [...input.available],
			detected: preselected,
			setup: input.setup,
		});
	}
	if (input.interactive) {
		return pickInitAgentsInteractively({
			available: [...input.available],
			detected,
			preselected,
			...(input.unusableCommands !== undefined
				? { unusableCommands: input.unusableCommands }
				: {}),
			setup: input.setup,
		});
	}
	return detected;
};

const defaultInitConfig: InitConfigFn = async (input) => {
	// For the Data API read, a failed credential read must not fail init: `initCmd` without a
	// client writes the same neon.ts it always has, and says so. Seeding has no such fallback.
	let project: Pick<
		ConfigInitProps,
		| "apiClient"
		| "apiKey"
		| "apiHost"
		| "projectId"
		| "branch"
		| "configDir"
		| "profile"
		| "oauthHost"
		| "clientId"
	> = {};
	if (input.project) {
		try {
			project = {
				...(await resolveInitConfigApi(input.project.auth)),
				projectId: input.project.projectId,
				...(input.project.branch !== undefined
					? { branch: input.project.branch }
					: {}),
				...(input.project.auth.configDir !== undefined
					? { configDir: input.project.auth.configDir }
					: {}),
				...(input.project.auth.profile !== undefined
					? { profile: input.project.auth.profile }
					: {}),
				...(input.project.auth.oauthHost !== undefined
					? { oauthHost: input.project.auth.oauthHost }
					: {}),
				...(input.project.auth.clientId !== undefined
					? { clientId: input.project.auth.clientId }
					: {}),
			};
		} catch (error) {
			if (input.fromBranch) {
				throw error;
			}
			log.warning(
				"Couldn't authenticate to read the Data API on the linked branch (%s); declaring it with Neon Auth.",
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	await initCmd({
		cwd: input.cwd,
		install: input.install,
		silent: true,
		requireInstall: true,
		...(input.fromBranch ? { fromBranch: true } : {}),
		...(input.services !== undefined ? { services: input.services } : {}),
		...(input.packageManager !== undefined
			? { packageManager: input.packageManager }
			: {}),
		...project,
	});
};

const defaultCreateClaimable: InitClaimFn = async (input) => {
	await createClaimableProject({
		_: ["claim", "create"],
		output: input.output,
		configDir: input.configDir,
		contextFile: input.contextFile,
		claimableHost:
			process.env.CLAIMABLE_NEON_HOST ?? DEFAULT_CLAIMABLE_ORIGIN,
		apiKey: input.apiKey,
		envPull: false,
		cwd: input.cwd,
		...(input.profile !== undefined ? { profile: input.profile } : {}),
		...(input.regionId !== undefined ? { regionId: input.regionId } : {}),
		...(input.projectName !== undefined
			? { projectName: input.projectName }
			: {}),
	});
};

/** Answers to questions only the in-place setup asks, so the choice is already made. */
const hasInPlaceSetupFlags = (props: InitProps): boolean =>
	props.skill !== undefined ||
	hasInitMcpFlags(props) ||
	props.claimable === true ||
	props.config !== undefined ||
	props.services !== undefined ||
	props.packageManager !== undefined;

/** `neon bootstrap . --template app` with the account and link flags init was given. */
const createApp = async (
	props: InitProps,
	cwd: string,
	linkInputs: InitLinkInputs,
	selectedTemplate: BootstrapTemplate,
) => {
	const { handler } = await import("../commands/bootstrap.js");
	return handler({
		...props,
		selectedTemplate,
		directory: cwd,
		template: "app",
		force: false,
		default: false,
		listTemplates: false,
		git: true,
		link: props.link !== false,
		linkInputs,
		printBanner: false,
	});
};

export const runInit = async (props: InitProps): Promise<void> => {
	if (props.output === "json" || props.output === "yaml") {
		throw new Error(
			`\`${getCliName()} init\` does not support --output. The commands it runs print their own output.`,
		);
	}

	const cwd = props.cwd ?? process.cwd();
	const contextFile = resolve(cwd, props.contextFile);
	const yes = props.yes === true;
	const analytics = props.analytics !== false;
	const nodeVersion = props.nodeVersion ?? process.version;
	const named = resolveNamedAgents(props.agent ?? []);
	assertNamedAgentTooling(named, "init", yes ? { yes: true } : undefined);
	assertAgentSetupFlags({
		skipAgents: props.agentSetup === false,
		namedAgents: named.length > 0,
		...(props.skill !== undefined ? { skills: props.skill } : {}),
		...(props.mcpConfigLocation !== undefined
			? { mcpConfigLocation: props.mcpConfigLocation }
			: {}),
		...(props.mcpAuth !== undefined ? { mcpAuth: props.mcpAuth } : {}),
		...(props.mcpProjectScoped === true ? { mcpProjectScoped: true } : {}),
	});
	const configDir = props.configDir ?? defaultDir;
	// plugins/skills need no Neon auth at all; mcp/env pull resolve it themselves, in-process,
	// exactly as the standalone commands do (see `init/auth.ts`) — this is that shared context.
	const auth: InitAuthOptions = {
		apiClient: props.apiClient,
		apiKey: props.apiKey,
		apiHost: props.apiHost,
		contextFile,
		...(props.configDir ? { configDir: props.configDir } : {}),
		...(props.profile ? { profile: props.profile } : {}),
		...(props.oauthHost ? { oauthHost: props.oauthHost } : {}),
		...(props.clientId ? { clientId: props.clientId } : {}),
		...(props.forceAuth !== undefined
			? { forceAuth: props.forceAuth }
			: {}),
		...(props.allowUnsafeTls !== undefined
			? { allowUnsafeTls: props.allowUnsafeTls }
			: {}),
	};
	// Raw values, because `config init` parses them again and warns about retired spellings.
	// Parsed here only so a bad value fails before any setup step runs.
	const servicesFlag = servicesFlagValue(props.services);
	if (props.config === false && servicesFlag !== undefined) {
		throw new Error(INIT_CONFIG_SERVICES_CONFLICT);
	}
	if (servicesFlag !== undefined) {
		parseConfigInitServices(servicesFlag);
	}
	const linkInputs: InitLinkInputs = {
		...(props.orgId ? { orgId: props.orgId } : {}),
		...(props.projectId ? { projectId: props.projectId } : {}),
		...(props.projectName ? { projectName: props.projectName } : {}),
		...(props.regionId ? { regionId: props.regionId } : {}),
		...(props.branch ? { branch: props.branch } : {}),
	};
	const hasAccountLinkInputs =
		props.orgId !== undefined ||
		props.projectId !== undefined ||
		props.branch !== undefined;
	const hasExplicitLinkInputs =
		hasAccountLinkInputs ||
		props.projectName !== undefined ||
		props.regionId !== undefined;

	const funnel = createInitFunnel();
	let outcome: InitFunnelOutcome = "error";
	let printed = false;
	let step: InitFunnelErrorStep = "setup";
	// Agent setup failures deferred so far, for an exit that never reaches a summary.
	let deferredFailureNext = (): string[] => [];
	// Set when the directory holds nothing but init's own files.
	let recorder: InitFileRecorder | undefined;
	const recording = <T>(
		step: keyof typeof INIT_STEP_FILES,
		work: () => Promise<T>,
	): Promise<T> => {
		const customContext = relative(cwd, contextFile);
		return recorder
			? recorder.during(
					(path) =>
						INIT_STEP_FILES[step](path) ||
						(step === "link" && path === customContext),
					work,
				)
			: work();
	};

	try {
		const detectOpts = {
			cwd,
			configDir,
			...(props.detectProjectAgents
				? { detectProjectAgents: props.detectProjectAgents }
				: {}),
			...(props.detectInstalledAgents
				? { detectInstalledAgents: props.detectInstalledAgents }
				: {}),
			...(props.detectAgent ? { detectAgent: props.detectAgent } : {}),
			...(props.hasLocalCredentials
				? { hasLocalCredentials: props.hasLocalCredentials }
				: {
						expiredSessionProfile: () =>
							expiredSessionProfile({ ...auth, configDir }),
					}),
			interactive: yes ? false : undefined,
		};
		const detection = await detectInitEnvironment(detectOpts);
		if (yes) {
			detection.interactive = false;
		}
		if (analytics) {
			emitInitStart(
				initStartProperties({
					initRunId: funnel.initRunId,
					detection,
				}),
			);
		}

		if (shouldPrintInitBanner(yes)) {
			printInitBanner();
		}
		if (detection.expiredSession !== null) {
			log.warning(expiredSessionWarning(detection.expiredSession));
		}

		if (experimentalEnabled()) {
			if (detection.emptyDirectory) forgetInitFiles(configDir, cwd);
			if (
				detection.emptyDirectory ||
				holdsOnlyInitFiles(configDir, cwd)
			) {
				recorder = new InitFileRecorder(configDir, cwd);
			}
		}
		let appTemplate = recorder
			? await findExperimentalTemplate("app")
			: undefined;
		if (
			appTemplate &&
			detection.emptyDirectory &&
			detection.interactive &&
			getCliAgent(process.env) === undefined &&
			!hasInPlaceSetupFlags(props)
		) {
			if (await pickCreateAppInteractively()) {
				recorder = undefined;
				const result = await createApp(
					props,
					cwd,
					linkInputs,
					appTemplate,
				);
				funnel.link = result?.linked ? "linked" : "skipped";
				outcome = "success";
				recordCommandSuccessExtras({ init_kind: "empty-template" });
				return;
			}
			appTemplate = undefined;
		}

		const skipAgents = props.agentSetup === false;
		const modeArgs = {
			yes,
			interactive:
				detection.interactive ||
				props.pickMode !== undefined ||
				props.pickAgentSetup !== undefined,
			skipAgents,
			namedAgents: named.length > 0,
			noLink: props.link === false,
			hasLinkInputs: hasExplicitLinkInputs,
			claimable: props.claimable === true,
			...(props.skill !== undefined ? { skills: props.skill } : {}),
			...(props.mcpConfigLocation !== undefined
				? { mcpConfigLocation: props.mcpConfigLocation }
				: {}),
			...(props.mcpAuth !== undefined ? { mcpAuth: props.mcpAuth } : {}),
			...(props.mcpProjectScoped === true
				? { mcpProjectScoped: true }
				: {}),
			...(props.config !== undefined ? { configFlag: props.config } : {}),
			...(servicesFlag !== undefined ? { services: servicesFlag } : {}),
		};
		resolveInitMode(modeArgs);

		const modeResolution = resolveInitMode({
			...modeArgs,
			interactive:
				detection.interactive ||
				props.pickMode !== undefined ||
				props.pickAgentSetup !== undefined,
		});

		const mode: InitMode =
			modeResolution.kind === "ask"
				? props.pickMode !== undefined
					? await props.pickMode()
					: props.pickAgentSetup !== undefined ||
							props.pickProjectSetup !== undefined ||
							props.pickConfig !== undefined
						? "custom"
						: await pickInitModeInteractively()
				: modeResolution.kind;
		funnel.mode = mode;

		const alreadyLinked = isLinked(contextFile);
		const existingConfig = hasNeonConfigFile(cwd);
		const existingFilename = neonConfigFilename(cwd);
		const claimableExisting =
			alreadyLinked &&
			readLinkedClaimableCredentials(
				configDir,
				readContextFile(contextFile),
			) !== null;

		if (props.claimable === true) {
			if (props.link === false) {
				throw new Error(CLAIMABLE_NO_LINK);
			}
			if (hasAccountLinkInputs) {
				throw new Error(CLAIMABLE_ACCOUNT_FLAGS);
			}
			if (alreadyLinked) {
				throw new Error(CLAIMABLE_ALREADY_LINKED);
			}
		}

		// Without credentials, -y signs in only for a coding agent on this machine, and only when it
		// would link; anywhere else it leaves linking as a next step. The sign-in starts before the
		// tooling installs so its wait overlaps them: agent harnesses kill long commands.
		const signInUnattended =
			yes &&
			!detection.authenticated &&
			props.link !== false &&
			props.claimable !== true &&
			!(alreadyLinked && !hasExplicitLinkInputs) &&
			canSignInUnattended();
		const signInTimeoutSeconds =
			props.signInTimeoutSeconds ?? UNATTENDED_SIGN_IN_SECONDS;
		let signInFailure: unknown;
		let signInStopped: "timed-out" | "failed" | undefined;
		let signedInHere = false;
		let pendingSignIn:
			| Promise<{ ok: true } | { ok: false; error: unknown }>
			| undefined;
		if (signInUnattended) {
			printInitProgress(PROGRESS.auth);
			pendingSignIn = signInBeforeLink(auth, signInTimeoutSeconds).then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error }),
			);
		}

		const recommended = mode === "recommended";
		const targets = named.length > 0 ? named : detection.detectedAgents;
		// Spawns `<command> --version`, so only the branches that may install a plugin run it.
		let probedPluginCommands: UnusablePluginsCommand[] | undefined;
		const unusablePluginCommands = (): UnusablePluginsCommand[] => {
			probedPluginCommands ??= unusablePluginsCommands(targets, { cwd });
			return probedPluginCommands;
		};
		let missingCommands: UnusablePluginsCommand[] | undefined;
		const missingPluginCommands = (): UnusablePluginsCommand[] => {
			missingCommands ??= missingPluginsCommands(targets, { cwd });
			return missingCommands;
		};
		const unavailablePluginAgents = (): AgentType[] =>
			unusablePluginCommands().map((row) => row.agent);
		// Copilot CLI and Grok Build are detected from config paths (~/.copilot, a project
		// .mcp.json, .grok) that exist without their CLI installed.
		const installedDetectedAgents = (): AgentType[] => {
			const missing = new Set(
				missingPluginCommands().map((row) => row.agent),
			);
			return detection.detectedAgents.filter((id) => !missing.has(id));
		};
		let warnedSkipped = false;
		const unattendedDetectedAgents = (): AgentType[] => {
			if (named.length > 0) {
				return detection.detectedAgents;
			}
			if (!warnedSkipped) {
				warnedSkipped = true;
				warnSkippedAgents(missingPluginCommands());
			}
			return installedDetectedAgents();
		};

		// An unreadable stored credential still links, so the link step reports it, but cannot
		// mint an MCP key, so MCP defaults to OAuth as it does when signed out.
		const canMintMcpKey =
			detection.authenticated && !detection.credentialUnreadable;
		let tooling: InitToolingPlan = { setup: "skip" };
		let mcpAuth: InitMcpAuthChoice | undefined = props.mcpAuth;
		let mcpAuthChosen = props.mcpAuth !== undefined;
		let mcpConfigLocation: InitMcpConfigLocation =
			props.mcpConfigLocation ?? "global";
		let selectedSkills: readonly string[] | undefined = props.skill;
		let delayMcp = false;
		// Defaults install what this Node.js can run. Skills the user asked for still fail.
		let defaultAgentSetup = recommended;

		if (recommended) {
			tooling =
				named.length > 0
					? splitInitTooling(
							named,
							"global",
							unavailablePluginAgents(),
						)
					: recommendedTooling(
							unattendedDetectedAgents(),
							unavailablePluginAgents(),
						);
			if (named.length === 0 && unattendedDetectedAgents().length === 0) {
				printInitProgress(NO_AGENTS_FALLBACK_STATUS);
			}
			warnUnusablePluginCommands(unusablePluginCommands(), tooling);
			mcpAuth =
				!canMintMcpKey &&
				(tooling.setup === "skills-mcp" || tooling.setup === "mixed")
					? "oauth"
					: mcpAuth;
		} else {
			const inferred = inferInitAgentSetup({
				skipAgents,
				hasMcpFlags: hasInitMcpFlags(props),
				namedAgents: named.length > 0,
				yes,
				canAsk:
					detection.interactive || props.pickAgentSetup !== undefined,
				...(props.skill !== undefined ? { skills: props.skill } : {}),
			});
			if (inferred.kind === "skip") {
				tooling = { setup: "skip" };
			} else if (inferred.kind === "auto") {
				defaultAgentSetup = true;
				const autoAgents =
					named.length > 0 ? named : unattendedDetectedAgents();
				tooling = splitInitTooling(
					autoAgents,
					mcpConfigLocation,
					unavailablePluginAgents(),
				);
				warnUnusablePluginCommands(unusablePluginCommands(), tooling);
				if (tooling.setup === "skip" && yes && named.length === 0) {
					tooling = recommendedTooling([]);
					printInitProgress(NO_AGENTS_FALLBACK_STATUS);
				}
			} else {
				const setup: InitAgentSetupChoice | "skills" =
					inferred.kind === "ask"
						? await (
								props.pickAgentSetup ??
								pickAgentSetupInteractively
							)()
						: inferred.kind;
				if (setup !== "skip") {
					const namedFallback = named.length === 0;
					const pickAgents = (
						setup: "plugin" | "skills" | "mcp",
						available: readonly AgentType[],
					) =>
						pickOrDetectAgents({
							named,
							available,
							// Without a picker this list is installed as is; a picker lets the user
							// opt in, so it lists the agent unchecked.
							detected:
								props.pickAgents === undefined &&
								!detection.interactive
									? unattendedDetectedAgents()
									: detection.detectedAgents,
							// Detected agents are not run before the user picks; installing a
							// picked agent probes its command.
							preselected: installedDetectedAgents(),
							...(setup === "plugin"
								? { unusableCommands: missingPluginCommands() }
								: {}),
							interactive: detection.interactive,
							setup,
							pickAgents: props.pickAgents,
						});
					if (setup === "plugin" || setup === "skills") {
						const available =
							setup === "plugin"
								? pluginsInstallableAgents()
								: [...skillsInstallableAgents()];
						const selected = await pickAgents(setup, available);
						if (selected === undefined) {
							tooling = { setup: "skip" };
						} else if (setup === "plugin") {
							const pluginAgents = new Set(
								pluginsInstallableAgents(),
							);
							tooling = splitInitTooling(
								selected.filter((id) => pluginAgents.has(id)),
								mcpConfigLocation,
							);
						} else {
							tooling = skillsTooling(selected, namedFallback);
						}
					} else {
						const skillsAvailable = skillsInstallableAgents();
						const skillsSelection =
							named.length > 0
								? named.filter((id) =>
										skillsAvailable.includes(id),
									)
								: await pickAgents("skills", skillsAvailable);
						if (
							skillsSelection !== undefined &&
							selectedSkills === undefined &&
							inferred.kind === "ask"
						) {
							selectedSkills =
								props.pickSkills !== undefined
									? await props.pickSkills()
									: detection.interactive
										? await pickInitSkillsInteractively()
										: undefined;
						}
						const mcpSelection =
							named.length > 0
								? named
								: // Unfiltered by location so validateMcpConfigLocationSupport
									// rejects or warns about agents the location cannot serve.
									await pickAgents(
										"mcp",
										mcpInstallableAgents("global"),
									);
						if (mcpSelection !== undefined) {
							mcpConfigLocation =
								props.mcpConfigLocation ??
								(yes
									? "global"
									: props.pickMcpConfigLocation !== undefined
										? await props.pickMcpConfigLocation()
										: detection.interactive
											? await pickInitMcpConfigLocationInteractively()
											: "global");
							if (mcpSelection.length > 0) {
								validateMcpConfigLocationSupport(
									mcpSelection,
									mcpConfigLocation,
								);
							}
							const pickAuth =
								props.pickMcpAuth ??
								(detection.interactive
									? pickInitMcpAuthInteractively
									: undefined);
							const chosenAuth =
								props.mcpAuth ??
								(yes
									? undefined
									: await pickAuth?.({
											authenticated: canMintMcpKey,
										}));
							mcpAuthChosen = chosenAuth !== undefined;
							mcpAuth =
								chosenAuth ??
								(canMintMcpKey && props.claimable !== true
									? "api-key"
									: "oauth");
						}
						tooling = skillsMcpTooling(
							skillsSelection,
							mcpSelection,
							mcpConfigLocation,
							namedFallback,
						);
					}
				}
			}
		}

		funnel.agentSetup = funnelAgentSetup(tooling);

		const usesMcp =
			(tooling.setup === "skills-mcp" || tooling.setup === "mixed") &&
			tooling.mcpAgents.length > 0;
		if (
			mcpAuth === undefined &&
			usesMcp &&
			(!canMintMcpKey || props.claimable === true)
		) {
			mcpAuth = "oauth";
		}
		delayMcp =
			usesMcp &&
			(mcpAuth === "api-key" || props.mcpProjectScoped === true);

		const mcpOauth = mcpAuth === "oauth";
		const earlyTooling = delayMcp ? withoutMcp(tooling) : tooling;
		// Reported after the remaining steps run, so one missing MCP key does not
		// leave the directory without a link or neon.ts.
		const mcpState: {
			error?: Error;
			reason?: McpKeyFailure;
			pinId?: string;
			/** Formatted `--project-id` value for MCP that waits on a deferred link. */
			deferredPin?: string;
		} = {};
		// Reported after project setup, so an agent that cannot install does not leave the
		// directory without the link and neon.ts it asked for.
		const toolingFailures: {
			step: ToolingStep;
			command: string;
			error: unknown;
		}[] = [];
		let skippedSkillsCommand: string | undefined;
		const reportedTooling = (): InitToolingPlan => {
			const dropped = new Set(
				toolingFailures.map((failure) => failure.step.kind),
			);
			if (skippedSkillsCommand !== undefined) {
				dropped.add("skills");
			}
			if (
				mcpState.error !== undefined ||
				mcpState.deferredPin !== undefined
			) {
				dropped.add("mcp");
			}
			return withoutKinds(tooling, dropped);
		};
		const agentsRow = (): string => {
			const reported = reportedTooling();
			return (toolingFailures.length > 0 ||
				skippedSkillsCommand !== undefined) &&
				reported.setup === "skip"
				? AGENTS_NOT_INSTALLED
				: agentsRowValue({
						tooling: reported,
						installed: funnel.agentsInstalled,
					});
		};
		const toolingFailedNextLines = (): string[] => {
			const gitFailures = toolingFailures.filter(
				(failure) => initErrorCode(failure.error) === "GIT_NOT_FOUND",
			);
			const gitPluginAgents = gitFailures.flatMap((failure) =>
				failure.step.kind === "plugins"
					? (failure.step.options.agents ?? [])
					: [],
			);
			const mcpAgents = mcpInstallableAgents("global").filter((id) =>
				gitPluginAgents.includes(id),
			);
			return joinNext(
				toolingFailedNext(
					toolingFailures.map((failure) => ({
						kind: failure.step.kind,
						command: failure.command,
						needsGit: gitFailures.includes(failure),
					})),
					mcpAgents.length === 0
						? undefined
						: [
								`${getCliName()} mcp -y --oauth`,
								...mcpAgents.map((agent) => `--agent ${agent}`),
							].join(" "),
				),
				skippedSkillsCommand === undefined
					? []
					: skillsNeedNodeNext({
							required: SKILLS_MIN_NODE,
							found: nodeVersion,
							command: skippedSkillsCommand,
						}),
			);
		};
		const mcpCommand = (projectIdArg: string | undefined): string =>
			[
				`${getCliName()} mcp -y`,
				...(mcpConfigLocation === "project" ? ["--project"] : []),
				...(projectIdArg !== undefined
					? [`--project-id ${projectIdArg}`]
					: []),
				...("mcpAgents" in tooling ? tooling.mcpAgents : []).map(
					(agent) => `--agent ${agent}`,
				),
			].join(" ");
		const mcpFailedNext = (): string[] =>
			mcpState.error === undefined
				? []
				: mcpKeyFailedNext(
						mcpState.reason ?? "cannot-mint",
						mcpCommand(
							mcpState.pinId !== undefined
								? quoteFlagValue(mcpState.pinId)
								: undefined,
						),
					);
		deferredFailureNext = () =>
			joinNext(toolingFailedNextLines(), mcpFailedNext());
		const mcpDeferredNext = (): string[] =>
			mcpState.deferredPin === undefined
				? []
				: mcpAfterLinkNext(
						`${mcpCommand(mcpState.deferredPin)}${mcpOauth ? " --oauth" : ""}`,
					);
		// One step at a time, so a plugin that cannot install does not skip skills or MCP
		// for the other agents.
		const runTooling = async (
			steps: ReturnType<typeof planInitToolingSteps>,
			plan: InitToolingPlan,
		): Promise<void> => {
			for (const toolingStep of steps) {
				let completed: ToolingStep["kind"][];
				try {
					completed = await recording("tooling", () =>
						runToolingSteps([toolingStep], {
							cwd,
							output: props.output,
							auth,
							operations: props.operations,
							narrate: "human",
							mcpOauthFallback: !mcpAuthChosen,
						}),
					);
				} catch (error) {
					if (error instanceof InitCancelled) {
						throw error;
					}
					if (error instanceof CannotMintApiKeyError) {
						mcpState.error = error;
						mcpState.reason = "cannot-mint";
					} else {
						toolingFailures.push({
							step: toolingStep,
							command: `${getCliName()} ${toolingStepCommandText(toolingStep)}`,
							error,
						});
					}
					recordInitError(funnel, toolingStep.kind, error);
					continue;
				}
				if (completed.includes(toolingStep.kind)) {
					funnel.toolingInstalled.push(toolingStep.kind);
					funnel.agentsInstalled = uniqueAgents([
						...funnel.agentsInstalled,
						...agentsForStep(plan, toolingStep.kind),
					]);
				}
			}
		};

		let toolingSteps = planInitToolingSteps({
			tooling: earlyTooling,
			yes: true,
			skillsGlobal: recommended,
			mcpOauth,
			mcpProject: mcpConfigLocation === "project",
			...(selectedSkills !== undefined ? { skills: selectedSkills } : {}),
		});
		const skillsStep = toolingSteps.find(
			(planned) => planned.kind === "skills",
		);
		const skillsNodeFailure = defaultAgentSetup
			? skillsNodeError(nodeVersion)
			: undefined;
		if (skillsStep !== undefined && skillsNodeFailure !== undefined) {
			skippedSkillsCommand = `${getCliName()} ${toolingStepCommandText(skillsStep)}`;
			recordInitError(funnel, "skills", skillsNodeFailure);
			toolingSteps = toolingSteps.filter(
				(planned) => planned !== skillsStep,
			);
		}
		if (toolingSteps.length > 0) {
			await runTooling(toolingSteps, earlyTooling);
		}

		step = "link";
		let projectSetup: InitProjectSetupChoice | "skip" | "already" = "skip";
		let claimExpiresAt: string | undefined;
		let linkedExisting = false;
		const noLink = props.link === false;
		const linkByDefault =
			detection.authenticated ||
			(hasExplicitLinkInputs && !yes) ||
			signInUnattended;

		if (noLink) {
			funnel.link = alreadyLinked ? "already_linked" : "skipped";
			projectSetup = "skip";
		} else if (alreadyLinked && !hasExplicitLinkInputs) {
			funnel.link = claimableExisting ? "claimable" : "already_linked";
			projectSetup = "already";
			if (claimableExisting) {
				const stored = readLinkedClaimableCredentials(
					configDir,
					readContextFile(contextFile),
				);
				claimExpiresAt = stored?.expiresAt;
			}
		} else if (recommended) {
			if (linkByDefault) {
				projectSetup = "link";
			} else if (detection.interactive && !yes) {
				projectSetup = "link";
			} else {
				projectSetup = "skip";
				funnel.link = "skipped";
			}
		} else if (props.claimable === true) {
			projectSetup = "claimable";
		} else if (linkByDefault) {
			projectSetup = "link";
		} else if (yes) {
			projectSetup = "skip";
			funnel.link = "skipped";
		} else if (
			props.pickProjectSetup !== undefined ||
			detection.interactive
		) {
			projectSetup = await (
				props.pickProjectSetup ?? pickInitProjectSetupInteractively
			)();
		} else {
			throw new Error(
				nonTtyLinkNeedsAuth(
					initSignInGuidance(
						props,
						deferredLinkCommands(props, linkInputs),
					),
				),
			);
		}

		// Pulling before neon.ts exists would miss the services it declares.
		const deferLinkPull = !existingConfig && props.config !== false;
		const linkProps: InitLinkProps = {
			apiClient: props.apiClient,
			apiKey: props.apiKey,
			apiHost: props.apiHost,
			output: props.output,
			contextFile,
			yes,
			clear: false,
			checks: true,
			envPull: true,
			deferEnvPull: deferLinkPull,
			config: false,
			cwd,
			...linkInputs,
			...(props.configDir ? { configDir: props.configDir } : {}),
			...(props.profile ? { profile: props.profile } : {}),
			...(props.oauthHost ? { oauthHost: props.oauthHost } : {}),
			...(props.clientId ? { clientId: props.clientId } : {}),
			...(props.forceAuth !== undefined
				? { forceAuth: props.forceAuth }
				: {}),
			...(props.allowUnsafeTls !== undefined
				? { allowUnsafeTls: props.allowUnsafeTls }
				: {}),
		};

		if (
			usesMcp &&
			mcpAuth === "api-key" &&
			(projectSetup === "claimable" || props.claimable === true)
		) {
			throw new Error(CLAIMABLE_MCP_API_KEY);
		}

		if (projectSetup === "claimable") {
			step = "claimable";
			printInitProgress(PROGRESS.claim);
			const createClaim = props.createClaimable ?? defaultCreateClaimable;
			await recording("link", () =>
				createClaim({
					cwd,
					configDir,
					contextFile,
					output: props.output,
					apiKey: props.apiKey,
					...(props.profile !== undefined
						? { profile: props.profile }
						: {}),
					...(props.regionId !== undefined
						? { regionId: props.regionId }
						: {}),
					...(props.projectName !== undefined
						? { projectName: props.projectName }
						: {}),
				}),
			);
			funnel.link = "claimable";
			const stored = readLinkedClaimableCredentials(
				configDir,
				readContextFile(contextFile),
			);
			claimExpiresAt = stored?.expiresAt;
		} else if (projectSetup === "link") {
			step = "link";
			if (pendingSignIn !== undefined) {
				// A timed-out sign-in finishes as unauthenticated -y does; a rejected or broken one
				// does too, then exits 1.
				const signIn = await pendingSignIn;
				if (signIn.ok) {
					signedInHere = true;
				} else {
					recordInitError(funnel, "link", signIn.error);
					funnel.link = "skipped";
					if (signIn.error instanceof SignInTimeoutError) {
						signInStopped = "timed-out";
					} else {
						signInStopped = "failed";
						signInFailure = signIn.error;
					}
				}
			}
			if (signInStopped === undefined) {
				printInitProgress(
					detection.authenticated || signedInHere
						? PROGRESS.link
						: PROGRESS.auth,
				);
				const linkProject = props.linkProject ?? runAuthenticatedLink;
				const linkResult = await recording("link", () =>
					linkProject(linkProps),
				);
				linkedExisting = linkResult?.created === false;
				funnel.link = "linked";
			}
		}

		// With org, project, and branch all named, the pin needs no API call. Neon
		// verifies it on the first command that reaches it.
		const pinnedOffline =
			funnel.link === "skipped" &&
			!noLink &&
			linkInputs.orgId !== undefined &&
			linkInputs.projectId !== undefined &&
			linkInputs.branch !== undefined &&
			linkInputs.projectName === undefined &&
			linkInputs.regionId === undefined;
		if (pinnedOffline) {
			step = "link";
			await recording("link", () =>
				runLink({ ...linkProps, checks: false, envPull: false }),
			);
			funnel.link = "linked";
		}

		if (
			delayMcp &&
			tooling.setup !== "skip" &&
			props.mcpProjectScoped === true &&
			funnel.link === "skipped" &&
			!noLink
		) {
			// The pin would name the old project, or none, until the deferred link runs.
			mcpState.deferredPin =
				linkInputs.projectId !== undefined
					? quoteFlagValue(linkInputs.projectId)
					: "<project-id>";
		} else if (
			delayMcp &&
			tooling.setup !== "skip" &&
			mcpAuth === "api-key" &&
			// Only -y is still signed out here; without it, link may have signed in.
			yes &&
			!detection.authenticated &&
			!signedInHere
		) {
			mcpState.error = new Error(MCP_API_KEY_NEEDS_AUTH);
			mcpState.reason = "signed-out";
			recordInitError(funnel, "mcp", mcpState.error);
			const linkedId = readContextFile(contextFile).projectId;
			if (
				props.mcpProjectScoped === true &&
				typeof linkedId === "string"
			) {
				mcpState.pinId = linkedId;
			}
		} else if (delayMcp && tooling.setup !== "skip") {
			step = "mcp";
			const linkedId = readContextFile(contextFile).projectId;
			let pinId: string | undefined;
			if (props.mcpProjectScoped === true) {
				if (typeof linkedId !== "string" || linkedId.length === 0) {
					throw new Error(MCP_SCOPED_NEEDS_PROJECT);
				}
				pinId = linkedId;
			}
			const mcpOnly: InitToolingPlan =
				tooling.setup === "skills-mcp"
					? {
							setup: "skills-mcp",
							skillsAgents: [],
							mcpAgents: tooling.mcpAgents,
						}
					: tooling.setup === "mixed"
						? {
								setup: "skills-mcp",
								skillsAgents: [],
								mcpAgents: tooling.mcpAgents,
							}
						: { setup: "skip" };
			const mcpSteps = planInitToolingSteps({
				tooling: mcpOnly,
				yes: true,
				skillsGlobal: recommended,
				mcpOauth,
				mcpProject: mcpConfigLocation === "project",
				...(pinId !== undefined ? { mcpProjectId: pinId } : {}),
			});
			mcpState.pinId = pinId;
			if (mcpSteps.length > 0) {
				await runTooling(mcpSteps, mcpOnly);
			}
		}

		step = "config";
		const canAskConfig =
			props.pickConfig !== undefined || detection.interactive;
		const configResolution = resolveInitConfigChoice({
			flag: recommended ? (props.config ?? true) : props.config,
			yes: recommended || yes,
			canAsk: canAskConfig,
			existingConfig,
			...(servicesFlag !== undefined ? { services: servicesFlag } : {}),
		});
		const accepted =
			configResolution.kind === "ask"
				? await (props.pickConfig ?? pickInitConfigInteractively)()
				: undefined;
		let configPlan = configPlanFromResolution(configResolution, accepted);
		// An existing project's branch may already run services the starter policy would leave
		// out of the env pull, and that a deploy would switch off, so its neon.ts is read from
		// the branch instead of picked. `--services` still wins.
		const seedFromBranch =
			configPlan.kind === "write" &&
			!existingConfig &&
			linkedExisting &&
			servicesFlag === undefined;

		if (
			configPlan.kind === "write" &&
			!existingConfig &&
			!seedFromBranch &&
			configPlan.services === undefined &&
			!recommended &&
			servicesFlag === undefined &&
			(detection.interactive || props.pickServices !== undefined)
		) {
			const picked = await (
				props.pickServices ?? pickInitServicesInteractively
			)();
			configPlan = {
				kind: "write",
				services: picked.length === 0 ? ["postgres"] : picked,
			};
		}

		if (
			recommended &&
			configPlan.kind === "write" &&
			!existingConfig &&
			!seedFromBranch
		) {
			configPlan = {
				kind: "write",
				services: servicesFlag ?? ["postgres"],
			};
		}

		let wroteNewFile = false;
		let extraServices = false;
		let declared: NeonService[] = [];
		let selectedServices: NeonService[] | null = null;
		const linkDeferredPull =
			deferLinkPull &&
			projectSetup === "link" &&
			funnel.link === "linked";
		if (configPlan.kind === "write") {
			const planned =
				existingConfig || seedFromBranch
					? undefined
					: (configPlan.services ?? ["postgres"]);
			if (seedFromBranch) {
				wroteNewFile = true;
			} else if (planned !== undefined) {
				declared = parseConfigInitServices(planned);
				extraServices = declared.length > 0;
				selectedServices = expandTelemetryServices(declared);
				funnel.services = selectedServices;
				wroteNewFile = true;
			} else {
				selectedServices = null;
			}
			let pm = props.packageManager;
			if (pm === undefined) {
				pm = recommended
					? resolvePackageManager(cwd)
					: inferPackageManager(cwd);
			}
			if (pm === undefined) {
				if (
					props.pickPackageManager !== undefined ||
					detection.interactive
				) {
					pm =
						(await (
							props.pickPackageManager ??
							pickInitPackageManagerInteractively
						)()) ?? resolvePackageManager(cwd);
				} else {
					pm = resolvePackageManager(cwd);
				}
			}
			if (!existingConfig) {
				printInitProgress(PROGRESS.config);
			}
			printInitProgress(PROGRESS.install(pm));
			// Only a verified link has credentials to read the branch with; a skipped or
			// offline pin would turn the lookup into a login prompt.
			const readableProject =
				funnel.link !== "skipped" &&
				!pinnedOffline &&
				(seedFromBranch || declared.includes("data-api"))
					? readContextFile(contextFile)
					: undefined;
			const readableBranch =
				readableProject !== undefined
					? contextBranch(readableProject)
					: undefined;
			try {
				await recording("config", () =>
					(props.initConfig ?? defaultInitConfig)({
						cwd,
						install: true,
						packageManager: pm,
						...(planned !== undefined ? { services: planned } : {}),
						...(seedFromBranch ? { fromBranch: true } : {}),
						...(typeof readableProject?.projectId === "string"
							? {
									project: {
										projectId: readableProject.projectId,
										...(readableBranch !== undefined
											? { branch: readableBranch }
											: {}),
										auth,
									},
								}
							: {}),
					}),
				);
			} catch (error) {
				if (error instanceof ConfigInstallFailed) {
					const failed = installFailedNext(
						error.command,
						linkDeferredPull,
						error.message,
						error.hint,
					);
					printInitDone(
						formatInitDone({
							heading: failed.heading,
							body: failed.body,
							rows: [],
							next: joinNext(
								failed.next,
								joinNext(
									toolingFailedNextLines(),
									mcpFailedNext(),
								),
							),
						}),
					);
					printed = true;
					outcome = "error";
					throw error;
				}
				throw error;
			}
			funnel.config = existingConfig
				? "existing"
				: seedFromBranch
					? "seeded"
					: "created";
		} else {
			funnel.config = "skipped";
		}

		const context = readContextFile(contextFile);
		const branch = contextBranch(context);
		const linked = isLinked(contextFile);
		// A skipped link leaves either no pin or one the account flags asked to replace,
		// and an offline pin has no credentials to pull with.
		const envPullPlan: InitEnvPull =
			funnel.link === "skipped" || pinnedOffline
				? { kind: "skip" }
				: initEnvPullAfterConfig({
						linkDeferredPull,
						wroteNewFile,
						declared,
						claimable: funnel.link === "claimable",
						...(typeof context.projectId === "string"
							? { projectId: context.projectId }
							: {}),
						...(branch !== undefined ? { branch } : {}),
					});

		if (envPullPlan.kind !== "skip") {
			step = "env_pull";
			try {
				const { projectId } = context;
				if (
					typeof projectId !== "string" ||
					typeof branch !== "string"
				) {
					throw new Error(
						"Env pull requires a linked project and branch.",
					);
				}
				printInitProgress(PROGRESS.env);
				await recording("link", () =>
					raceSigint(
						(props.envPull ?? defaultPullInitEnv)({
							...auth,
							output: props.output,
							cwd,
							projectId,
							branch,
							...(envPullPlan.kind === "services"
								? {
										services: envPullPlan.services,
										envKeys: envPullPlan.envKeys,
										optionalServices:
											envPullPlan.optionalServices,
									}
								: {}),
						}),
					),
				);
			} catch (error) {
				// A SIGINT during the pull raced in as InitCancelled (see raceSigint): let it
				// fall through to the outer catch's cancelled-summary handling below, same as
				// a cancellation anywhere else in this function, rather than reporting it as
				// an env-pull failure here.
				if (error instanceof InitCancelled) {
					throw error;
				}
				const failed = envPullFailedNext();
				printInitDone(
					formatInitDone({
						heading: failed.heading,
						body: failed.body,
						rows: [
							{
								label: "Agents",
								value: agentsRow(),
							},
							{
								label: "Project",
								value: projectRowValue(funnel.link),
							},
							{
								label: "Config",
								value: configRowValue(
									funnel.config,
									existingFilename,
								),
							},
						],
						next: joinNext(
							failed.next,
							joinNext(toolingFailedNextLines(), mcpFailedNext()),
						),
					}),
				);
				printed = true;
				outcome = "error";
				throw error;
			}
		}

		const pendingUnauthed = funnel.link === "skipped" && !noLink;
		// The AI Gateway exists on every branch; its only setup is the credential the
		// env pull mints.
		const pendingServices =
			linked &&
			declared.some(
				(service) =>
					service !== "ai-gateway" || envPullPlan.kind === "skip",
			);
		const pendingClaimable =
			funnel.link === "claimable" && claimExpiresAt !== undefined;
		const pendingExisting =
			funnel.config === "existing" && linked && !wroteNewFile;
		const pending =
			pinnedOffline ||
			pendingUnauthed ||
			pendingServices ||
			(pendingClaimable && extraServices) ||
			pendingExisting;

		const next: string[] = [];
		const commands = deferredLinkCommands(props, linkInputs);
		if (signInStopped !== undefined) {
			next.push(signInStoppedNext(signInStopped, signInTimeoutSeconds));
		}
		if (pinnedOffline) {
			next.push(
				...offlinePinNext({
					guidance: initSignInGuidance(props, commands),
					...(extraServices || existingConfig
						? {}
						: { envPull: commands.envPull }),
				}),
			);
		} else if (pendingUnauthed) {
			const pinned = readContextFile(contextFile);
			next.push(
				...unattendedUnauthedNext({
					guidance: initSignInGuidance(props, commands),
					link: hasExplicitLinkInputs
						? commands.link
						: `${getCliName()} link`,
					deferred: hasExplicitLinkInputs,
					// `claim create` takes no account flags and refuses a directory that pins a project or an organization.
					claimCreate:
						!hasAccountLinkInputs &&
						pinned.projectId === undefined &&
						pinned.orgId === undefined
							? commands.claimCreate
							: undefined,
				}),
			);
			const deferredMcp = mcpDeferredNext();
			if (deferredMcp.length > 0) {
				next.push("", ...deferredMcp);
			}
		} else if (noLink && !alreadyLinked) {
			next.push(...skippedLinkNext());
		}
		if (pendingClaimable && extraServices && claimExpiresAt !== undefined) {
			if (next.length > 0) {
				next.push("");
			}
			next.push(...claimableThenServicesNext(claimExpiresAt));
		} else if (pendingClaimable && claimExpiresAt !== undefined) {
			if (next.length > 0) {
				next.push("");
			}
			next.push(...claimableNext(claimExpiresAt));
		} else if (wroteNewFile && linked) {
			if (next.length > 0) {
				next.push("");
			}
			next.push(
				...newConfigNext({
					skills: installsSkills(reportedTooling()),
					functions: declared.includes("functions"),
				}),
			);
		} else if (pendingExisting) {
			if (next.length > 0) {
				next.push("");
			}
			next.push(...existingConfigNext());
		}
		if (funnel.config === "skipped" && !existingConfig) {
			if (next.length > 0) {
				next.push("");
			}
			next.push(...configInitNext());
		}
		// First, because linking or claiming before it adds files bootstrap would stop at.
		if (appTemplate && recorder?.save()) {
			next.unshift(
				...createAppNext(commands.createApp),
				...(next.length > 0 ? [""] : []),
			);
		}

		outcome =
			pending && !pendingUnauthed && noLink
				? "success"
				: pending
					? "pending"
					: "success";
		if (pendingUnauthed) {
			outcome = "pending";
		}
		if (
			noLink &&
			!pendingUnauthed &&
			!pendingServices &&
			!pendingExisting
		) {
			outcome = "success";
		}
		if (skippedSkillsCommand !== undefined) {
			outcome = "pending";
		}
		const deferredError =
			toolingFailures[0]?.error ?? mcpState.error ?? signInFailure;
		if (deferredError !== undefined) {
			outcome = "error";
		}

		printInitDone(
			formatInitDone({
				heading: headingForKind(outcome),
				rows: [
					{
						label: "Agents",
						value: agentsRow(),
					},
					{
						label: "Project",
						value: pinnedOffline
							? PROJECT_PINNED_OFFLINE
							: projectRowValue(
									funnel.link ??
										(linked ? "already_linked" : null),
								),
					},
					{
						label: "Config",
						value: configRowValue(funnel.config, existingFilename),
					},
				],
				next: joinNext(
					joinNext(toolingFailedNextLines(), mcpFailedNext()),
					next,
				),
			}),
		);
		printed = true;
		if (deferredError !== undefined) {
			throw deferredError;
		}

		takeCommandSuccessExtras();
		recordCommandSuccessExtras({
			init_kind: detection.emptyDirectory ? "empty-skip" : "existing",
			...(extrasSetup(funnel.agentSetup) !== undefined
				? { agent_setup: extrasSetup(funnel.agentSetup) }
				: {}),
			tooling_installed: funnel.toolingInstalled,
		});
	} catch (error) {
		restoreCursor();
		if (error instanceof InitCancelled) {
			outcome = "aborted";
			if (!printed) {
				printInitDone(
					formatInitDone({
						heading: headingForKind("aborted"),
						body: CANCELLED_BODY,
						rows: [],
						next: [],
					}),
				);
			}
			throw error;
		}
		outcome = "error";
		recordInitExit(funnel, step, error);
		const deferred = deferredFailureNext();
		if (!printed && deferred.length > 0) {
			printInitDone(
				formatInitDone({
					heading: headingForKind("error"),
					rows: [],
					next: deferred,
				}),
			);
		}
		throw error;
	} finally {
		recorder?.save();
		finishInitFunnel(funnel, outcome, analytics);
	}
};

const uniqueAgents = (ids: readonly AgentType[]): AgentType[] => {
	const seen = new Set<AgentType>();
	const out: AgentType[] = [];
	for (const id of ids) {
		if (seen.has(id)) {
			continue;
		}
		seen.add(id);
		out.push(id);
	}
	return out;
};

const joinNext = (
	first: readonly string[],
	second: readonly string[],
): string[] =>
	first.length === 0 || second.length === 0
		? [...first, ...second]
		: [...first, "", ...second];

const withoutKinds = (
	tooling: InitToolingPlan,
	kinds: ReadonlySet<ToolingStep["kind"]>,
): InitToolingPlan => {
	switch (tooling.setup) {
		case "skip":
			return tooling;
		case "plugin":
			return kinds.has("plugins") ? { setup: "skip" } : tooling;
		case "skills":
			return kinds.has("skills") ? { setup: "skip" } : tooling;
		case "skills-mcp": {
			const skillsAgents = kinds.has("skills")
				? []
				: tooling.skillsAgents;
			const mcpAgents = kinds.has("mcp") ? [] : tooling.mcpAgents;
			return skillsAgents.length === 0 && mcpAgents.length === 0
				? { setup: "skip" }
				: { ...tooling, skillsAgents, mcpAgents };
		}
		case "mixed": {
			const skillsAgents = kinds.has("skills")
				? []
				: tooling.skillsAgents;
			const mcpAgents = kinds.has("mcp") ? [] : tooling.mcpAgents;
			if (!kinds.has("plugins")) {
				return { ...tooling, skillsAgents, mcpAgents };
			}
			return skillsAgents.length === 0 && mcpAgents.length === 0
				? { setup: "skip" }
				: { setup: "skills-mcp", skillsAgents, mcpAgents };
		}
		default: {
			const _exhaustive: never = tooling;
			return _exhaustive;
		}
	}
};

const withoutMcp = (tooling: InitToolingPlan): InitToolingPlan =>
	withoutKinds(tooling, new Set(["mcp"]));

/** The Neon plugin bundles the skills. */
const installsSkills = (tooling: InitToolingPlan): boolean =>
	tooling.setup === "skills-mcp"
		? tooling.skillsAgents.length > 0
		: tooling.setup !== "skip";

const agentsForStep = (
	tooling: InitToolingPlan,
	kind: ToolingStep["kind"],
): AgentType[] => {
	switch (kind) {
		case "plugins":
			return tooling.setup === "plugin"
				? [...tooling.agents]
				: tooling.setup === "mixed"
					? [...tooling.pluginAgents]
					: [];
		case "skills":
			return tooling.setup === "skills"
				? [...tooling.agents]
				: tooling.setup === "skills-mcp" || tooling.setup === "mixed"
					? [...tooling.skillsAgents]
					: [];
		case "mcp":
			return tooling.setup === "skills-mcp" || tooling.setup === "mixed"
				? [...tooling.mcpAgents]
				: [];
		default: {
			const _exhaustive: never = kind;
			return _exhaustive;
		}
	}
};
