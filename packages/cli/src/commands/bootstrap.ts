import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import prompts, { type InitialReturnValue } from "prompts";
import type yargs from "yargs";
import {
	recordCommandSuccessExtras,
	recordScaffoldedTemplate,
} from "../analytics.js";
import { defaultDir } from "../config.js";
import { ConfigEditError } from "../config_edit.js";
import { contextBranch, readContextFile } from "../context.js";
import { experimentalEnabled, isInteractiveTerminal } from "../env.js";
import { resolveEnvFilePath } from "../env_file.js";
import { didYouMean, REDACTED_INVALID_VALUE } from "../errors.js";
import type { InitAuthOptions } from "../init/auth.js";
import {
	BootstrapInputError,
	type BootstrapTemplate,
	ensureTargetUsable,
	FALLBACK_TEMPLATES,
	fetchExperimentalTemplate,
	fetchTemplates,
	findTemplate,
	isExperimentalTemplate,
	scaffoldTemplate,
	type TemplateFile,
	templateDirName,
	templateIds,
} from "../init/bootstrap.js";
import {
	agentSetupDoneLabel,
	formatInitDone,
	printInitBanner,
	printInitDone,
	shouldPrintInitBanner,
} from "../init/chrome.js";
import type { InitDeployOptions } from "../init/deploy.js";
import {
	filesBesidesInit,
	forgetInitFiles,
	holdsOnlyInitFiles,
	mergeWithInitFiles,
} from "../init/init_files.js";
import {
	type InitLinkInputs,
	type InitLinkProps,
	type RunLink,
	runAuthenticatedLink,
} from "../init/link.js";
import {
	assertNamedAgentTooling,
	bootstrapSkillsMcpAgents,
	chooseYesAgentTooling,
	type InitAgentSetup,
	type InitAgentSetupResult,
	postScaffoldActions,
	projectContextFile,
	resolveNamedAgents,
} from "../init/plan.js";
import { formatTemplateTitle } from "../init/template_title.js";
import { runAgentTooling, type ToolingOperations } from "../init/tooling.js";
import {
	pickAgentSetupInteractively,
	pickInitLinkInteractively,
} from "../init/wizard.js";
import { log } from "../log.js";
import type { AgentType } from "../mcp/agents.js";
import { bootstrapPluginAgents } from "../plugins/targets.js";
import type { CommonProps } from "../types.js";
import { coerceAgentFlag } from "../utils/agent_flag.js";
import { getCliName } from "../utils/cli_name.js";
import { helpCsv, helpEpilogue } from "../utils/help_text.js";
import {
	foreignLockfiles,
	formatInstallCommand,
	formatScriptCommand,
	inferPackageManager,
	installArgs,
	installedPackageManagers,
	LOCKFILE_NAMES,
	type PackageManager,
	resolvePackageManager,
	runCommand,
} from "../utils/package_manager.js";
import { writer } from "../writer.js";

export type BootstrapProps = CommonProps & {
	directory?: string;
	template?: string;
	force: boolean;
	/** Run `neon deploy` after setup instead of asking. */
	deploy?: boolean;
	listTemplates: boolean;
	agent?: string[];
	default: boolean;
	/** Undefined when omitted, which a non-interactive run without `--default` treats as no install. */
	install?: boolean;
	git: boolean;
	link: boolean;
	agentSetup?: boolean;
	analytics?: boolean;
	/** Keeps re-executed children on the same account. */
	configDir?: string;
	profile?: string;
	oauthHost?: string;
	clientId?: string;
	forceAuth?: boolean;
	allowUnsafeTls?: boolean;
	/** Overrides the plugins/skills/mcp install functions (tests). Production calls the real ones in-process — see `packages/cli/AGENTS.md`. */
	operations?: Partial<ToolingOperations>;
	pickAgentSetup?: () => Promise<InitAgentSetup>;
	pickLink?: () => Promise<boolean>;
	linkProject?: RunLink;
	/** Overrides the in-process `neon deploy` (tests). */
	deployProject?: (options: InitDeployOptions) => Promise<void>;
	hasProjectPlugins?: (cwd: string) => Promise<boolean>;
	detectProjectAgents?: (
		cwd: string,
	) => readonly AgentType[] | Promise<readonly AgentType[]>;
	detectAgent?: () => AgentType | null;
	/**
	 * Nested from `init`: skip the banner (init already printed it), suppress
	 * link's neon.ts offer so init can ask once, skip the done summary (init
	 * prints one), and use init's human step labels.
	 */
	printBanner?: boolean;
	skipDoneSummary?: boolean;
	linkNoConfig?: boolean;
	linkInputs?: InitLinkInputs;
	narrate?: "command" | "human";
	/**
	 * Init already fetched this catalog entry. `--template` with a known id
	 * still prefers FALLBACK_TEMPLATES, which would ignore a source change
	 * the picker already showed.
	 */
	selectedTemplate?: BootstrapTemplate;
};

export type NestedBootstrapResult = {
	templateTitle: string;
	targetDir: string;
	hasNeonConfig: boolean;
	installed: boolean;
	installFailed: boolean;
	gitFailed: boolean;
	git: boolean;
	linked: boolean;
	skippedLinkForDeps: boolean;
	agentSetup: InitAgentSetupResult;
	agentsRan: boolean;
	deployed: boolean;
	/** The done summary's deploy next step, when it has one. */
	deployNext?: string;
};

// The directory positional is optional: omitting it in an interactive terminal
// prompts for one. In a non-interactive context a missing directory is an error.
export const command = "bootstrap [directory]";
export const describe =
	"Scaffold a new project from a Neon starter template, then install agent tooling and link a Neon project";

export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 bootstrap [directory] [options]")
		.positional("directory", {
			describe:
				'Directory to scaffold into. Use "." for the current directory. Omit to be prompted.',
			type: "string",
		})
		.options({
			template: {
				describe:
					"Template to use (skips the interactive picker). Run with --list-templates to see available templates.",
				type: "string",
			},
			"list-templates": {
				alias: ["list", "ls"],
				describe:
					"List available templates and exit. --output json and --output yaml print a machine-readable catalog.",
				type: "boolean",
				default: false,
			},
			force: {
				describe:
					"Scaffold into the target directory even if it is not empty (colliding files are overwritten).",
				type: "boolean",
				default: false,
			},
			default: {
				alias: "y",
				describe:
					"Quick start: scaffold the default template (or --template), then install, git, agent tooling (project folders, else the host CLI agent; if none, pass --agent or omit --default in a terminal), and link with defaults. If several organizations or projects exist, link prints IDs and exits",
				type: "boolean",
				default: false,
			},
			install: {
				describe:
					"Install dependencies after scaffolding. In interactive mode this is offered as a prompt; use --no-install to skip without being asked. Without a terminal, --install or --default installs.",
				type: "boolean",
			},
			git: {
				describe:
					"Initialize a git repository after scaffolding. In interactive mode this is offered as a prompt; use --no-git to skip without being asked.",
				type: "boolean",
				default: true,
			},
			link: {
				describe:
					"Link a Neon project after scaffolding. Templates with neon.ts link after install so env pull works; otherwise linking happens before install. In interactive mode this is offered as a prompt; use --no-link to skip without being asked.",
				type: "boolean",
				default: true,
			},
			"agent-setup": {
				type: "boolean",
				default: true,
				describe:
					"After scaffolding, install the Neon plugin or skills and MCP. Use --no-agent-setup to skip",
			},
			agent: {
				alias: "a",
				type: "array",
				string: true,
				describe:
					"Coding agent to install into (repeatable). Forwarded to plugins, or to skills and mcp. Skips agent selection. Values listed below",
				coerce: coerceAgentFlag,
			},
			deploy: {
				describe:
					"Run `neon deploy` once dependencies are installed and the project is linked, without asking. Fails if neon.ts reads an env var that is not set yet",
				type: "boolean",
				default: false,
			},
		})
		.example(
			"$0 bootstrap my-app",
			"Create ./my-app from an interactively chosen template",
		)
		.example(
			"$0 bootstrap . --template hono",
			"Scaffold the Hono template into the current directory",
		)
		.example(
			"$0 bootstrap my-app --default",
			"Skip the pickers; if several orgs or projects exist, link prints IDs and exits",
		)
		.example(
			"$0 bootstrap my-app --template hono --default --deploy",
			"Scaffold, install, link, and deploy without prompting",
		)
		.example(
			"$0 bootstrap --list-templates --output json",
			"Print the template catalog as JSON",
		)
		.example(
			"$0 bootstrap my-app --agent cursor --agent claude-code",
			"Skip agent selection; install the plugin for those agents",
		)
		.epilogue(
			helpEpilogue(
				"--agent / -a is forwarded to plugins, or to skills and mcp, not both. It skips agent selection, including with --default.",
				helpCsv("Plugin agents", bootstrapPluginAgents()),
				helpCsv("Skills and MCP agents", bootstrapSkillsMcpAgents()),
			),
		)
		.strict();

export const handler = async (
	props: BootstrapProps,
): Promise<NestedBootstrapResult | undefined> => {
	if (props.listTemplates) {
		const templates = await fetchTemplates();
		if (props.output === "json" || props.output === "yaml") {
			writer(props).end(
				templates.map((t) => ({
					id: t.id,
					title: t.title,
					description: t.description,
					services: t.services ?? [],
				})),
				{ fields: ["id", "title", "description", "services"] },
			);
			return;
		}
		for (const t of templates) {
			const services =
				t.services && t.services.length > 0
					? ` [${t.services.join(" · ")}]`
					: "";
			process.stdout.write(`${t.id} — ${t.description}${services}\n`);
		}
		return;
	}

	if (props.printBanner !== false && shouldPrintInitBanner(props.default)) {
		printInitBanner();
	}
	const named = resolveNamedAgents(props.agent ?? []);
	if (props.agentSetup !== false) {
		assertNamedAgentTooling(named, "bootstrap", {
			...(props.directory !== undefined && props.directory.length > 0
				? { directory: props.directory }
				: {}),
			...(props.default ? { yes: true } : {}),
		});
	}
	// --default is a non-interactive quick start: it fills in the template and
	// directory and runs setup without asking, so it must not fall into the
	// prompt path even on a TTY.
	const interactive = !props.default && isInteractiveTerminal();
	if (props.deploy) {
		assertDeployable(props, interactive);
	}
	const template =
		props.selectedTemplate ??
		(await resolveSelectedTemplate(
			props,
			interactive,
			await resolveTemplateList(props),
		));
	const targetDir = await resolveTargetDir(props, interactive, template);
	const configDir = props.configDir ?? defaultDir;
	const afterInit =
		!props.force &&
		isExperimentalTemplate(template.id) &&
		holdsOnlyInitFiles(configDir, targetDir)
			? describeInitSetup(props, targetDir)
			: undefined;
	if (!afterInit) {
		assertTargetUsable(props, template, targetDir, configDir);
	}
	const inferred = inferPackageManager(targetDir);
	const templateLockfiles = await scaffold(
		props,
		template,
		targetDir,
		configDir,
		afterInit !== undefined,
	);
	if (afterInit) forgetInitFiles(configDir, targetDir);
	recordScaffoldedTemplate(template.id);
	printScaffolded(template, targetDir);
	if (props.deploy && !hasNeonConfig(targetDir)) {
		throw new BootstrapInputError(
			`Template "${template.id}" has no neon.ts, so there is nothing to deploy. Re-run without --deploy.`,
			"TEMPLATE_NOT_DEPLOYABLE",
		);
	}
	const result = await runPostScaffoldSteps(
		// Init has set up the agents, or was told not to.
		afterInit && named.length === 0
			? { ...props, agentSetup: false }
			: props,
		targetDir,
		interactive,
		template,
		named,
		afterInit,
		{ inferred, templateLockfiles },
	);
	recordCommandSuccessExtras({ agent_setup: result.agentSetup });
	return result;
};

/**
 * The template list to choose from. When --template is given we try the
 * built-in fallback list first to avoid a network round-trip, only fetching the
 * remote manifest if the id isn't one of the defaults.
 */
const resolveTemplateList = async (
	props: BootstrapProps,
): Promise<BootstrapTemplate[]> => {
	if (props.template && isExperimentalTemplate(props.template)) {
		return [await fetchExperimentalTemplate(props.template)];
	}
	return props.template && findTemplate(FALLBACK_TEMPLATES, props.template)
		? FALLBACK_TEMPLATES
		: fetchTemplates();
};

const resolveSelectedTemplate = async (
	props: BootstrapProps,
	interactive: boolean,
	templates: BootstrapTemplate[],
): Promise<BootstrapTemplate> => {
	if (props.template) {
		const template = findTemplate(templates, props.template);
		if (!template) {
			throw new Error(
				`Unknown template ${REDACTED_INVALID_VALUE}.${didYouMean(
					[props.template],
					templates.map((candidate) => candidate.id),
				)} Available templates: ${templateIds(templates)}.`,
			);
		}
		return template;
	}

	// --default with no --template falls back to the first (default) template so
	// a bare `neon bootstrap my-app --default` works end to end.
	if (props.default) {
		const fallback = templates[0];
		if (!fallback) {
			throw new Error("No templates available to scaffold from.");
		}
		return fallback;
	}

	if (!interactive) {
		throw new Error(
			`No interactive terminal. No template selected; pass --template <id>. Available templates: ${templateIds(templates)}.`,
		);
	}

	const { id } = await prompts({
		onState: onPromptState,
		type: "select",
		name: "id",
		message: "Which template would you like to use?",
		choices: templates.map((template) => ({
			title: formatTemplateTitle(template),
			value: template.id,
		})),
		initial: 0,
	});
	const template = findTemplate(templates, id);
	if (!template) {
		throw new Error("No template selected.");
	}
	return template;
};

const resolveTargetDir = async (
	props: BootstrapProps,
	interactive: boolean,
	template: BootstrapTemplate,
): Promise<string> => {
	let dir = props.directory;
	if (dir === undefined) {
		// --default supplies a directory (the template's name) so the quick start
		// needs nothing but a template.
		if (props.default) {
			return resolve(process.cwd(), templateDirName(template));
		}
		if (!interactive) {
			throw new Error(
				`No interactive terminal. No target directory given; pass one, e.g. \`${getCliName()} bootstrap my-app\` (or "." for the current directory).`,
			);
		}
		const { value } = await prompts({
			onState: onPromptState,
			type: "text",
			name: "value",
			message: "Where should we scaffold your project?",
			initial: templateDirName(template),
			validate: (input: string) =>
				input && input.trim().length > 0
					? true
					: 'Enter a directory (use "." for the current directory).',
		});
		dir = String(value).trim();
	}
	return resolve(process.cwd(), dir === "." ? "" : dir);
};

/** What `neon init` decided in a directory bootstrap continues in. */
type InitSetup = {
	/** The project and branch `.neon` names. */
	link?: { projectId: string; branch: string };
};

const describeInitSetup = (
	props: BootstrapProps,
	targetDir: string,
): InitSetup => {
	const context = readContextFile(
		projectContextFile(targetDir, props.contextFile),
	);
	const branch = contextBranch(context);
	return typeof context.projectId === "string" && branch !== undefined
		? { link: { projectId: context.projectId, branch } }
		: {};
};

/** What there is to choose a package manager by, apart from asking. */
type PackageManagerHints = {
	/**
	 * That of the project around the target, else the one that started the CLI. Read before the
	 * template is written, whose lockfile is not the choice of the person who starts it.
	 */
	inferred: PackageManager | undefined;
	templateLockfiles: TemplateFile[];
};

/**
 * Another manager's lockfile would decide for every later command that detects one, and bun reads
 * the registry's addresses from a package-lock.json, which fails behind a company mirror.
 */
const removeForeignLockfiles = (
	targetDir: string,
	pm: PackageManager,
	{ templateLockfiles }: PackageManagerHints,
): void => {
	// Somebody can have installed in the app while a prompt waited.
	const isUnchanged = (file: TemplateFile): boolean => {
		const path = join(targetDir, file.path);
		return (
			file.kind === "file" &&
			existsSync(path) &&
			readFileSync(path).equals(file.bytes)
		);
	};
	const removed = foreignLockfiles(
		templateLockfiles.filter(isUnchanged).map(({ path }) => path),
		pm,
	);
	if (removed.length === 0) return;
	for (const name of removed) rmSync(join(targetDir, name));
	log.info(
		"Removed the template's %s, because this project uses %s.",
		removed.join(", "),
		pm,
	);
};

const LISTED_FILES = 5;

/** `--force` would overwrite what init wrote, so it is not offered while any of that is there. */
const assertTargetUsable = (
	props: BootstrapProps,
	template: BootstrapTemplate,
	targetDir: string,
	configDir: string,
): void => {
	if (props.force || !experimentalEnabled()) {
		ensureTargetUsable(targetDir, props.force);
		return;
	}
	const others = filesBesidesInit(configDir, targetDir);
	if (others !== undefined && isExperimentalTemplate(template.id)) {
		// Not in the error, because error telemetry would send the names.
		const more = others.length - LISTED_FILES;
		log.info(
			"Not written by `%s init`, or changed since: %s",
			getCliName(),
			others.slice(0, LISTED_FILES).join(", ") +
				(more > 0 ? `, and ${more} more` : ""),
		);
		ensureTargetUsable(
			targetDir,
			false,
			"Move the files listed above out of it and run this again, or choose an empty directory.",
		);
		return;
	}
	// Init keeps no record when the directory held other files before.
	const hasSetup =
		others !== undefined ||
		hasNeonConfig(targetDir) ||
		existsSync(join(targetDir, ".neon"));
	ensureTargetUsable(
		targetDir,
		false,
		hasSetup
			? "It already has a Neon setup. Choose an empty directory."
			: undefined,
	);
};

const scaffold = async (
	props: BootstrapProps,
	template: BootstrapTemplate,
	targetDir: string,
	configDir: string,
	afterInit: boolean,
): Promise<TemplateFile[]> => {
	let lockfiles: TemplateFile[] = [];
	log.info(
		"path" in template.source
			? 'Copying template "%s"…'
			: 'Fetching template "%s" from GitHub…',
		template.id,
	);
	const filesWritten = await scaffoldTemplate(template, targetDir, {
		onWarn: (message) => {
			log.warning(message);
		},
		prepare: (files) => {
			lockfiles = files.filter(({ path }) =>
				LOCKFILE_NAMES.includes(path),
			);
			if (!afterInit) return files;
			// The download took time in which a file could have changed.
			if (!holdsOnlyInitFiles(configDir, targetDir)) {
				assertTargetUsable(props, template, targetDir, configDir);
			}
			const merged = combineWithInit(targetDir, files);
			// It locks init's packages only, and a frozen install would refuse it.
			for (const name of LOCKFILE_NAMES) {
				rmSync(join(targetDir, name), { force: true });
			}
			return merged;
		},
	});
	log.info("Scaffolded %d files into %s.", filesWritten, targetDir);
	return lockfiles;
};

const combineWithInit = (
	targetDir: string,
	files: TemplateFile[],
): TemplateFile[] => {
	try {
		return mergeWithInitFiles(targetDir, files);
	} catch (error) {
		if (!(error instanceof ConfigEditError)) throw error;
		throw new BootstrapInputError(
			`${error.message}\nNothing was written. Delete neon.ts to use the template's, or choose an empty directory.`,
			"CONFIG_CONFLICT",
		);
	}
};

// ----------------------------------------------------------------------------
// Post-scaffold steps (install dependencies, git init, link to a Neon project)
// ----------------------------------------------------------------------------

const nestedResult = (
	template: BootstrapTemplate,
	targetDir: string,
	hasNeonConfig: boolean,
	outcome: {
		installed: boolean;
		installFailed: boolean;
		gitFailed: boolean;
		git: boolean;
		linked: boolean;
		skippedLinkForDeps: boolean;
		agentSetup: InitAgentSetupResult;
		agentsRan: boolean;
		deployed: boolean;
		deployNext?: string;
	},
): NestedBootstrapResult => ({
	templateTitle: template.title,
	targetDir,
	hasNeonConfig,
	...outcome,
});

const runPostScaffoldSteps = async (
	props: BootstrapProps,
	targetDir: string,
	interactive: boolean,
	template: BootstrapTemplate,
	named: readonly AgentType[],
	afterInit: InitSetup | undefined,
	pmHints: PackageManagerHints,
): Promise<NestedBootstrapResult> => {
	const { inferred } = pmHints;
	const defaultPm = inferred ?? resolvePackageManager(targetDir);
	const neonConfig = hasNeonConfig(targetDir);

	if (props.default) {
		return runDefaultSteps(
			props,
			targetDir,
			defaultPm,
			neonConfig,
			template,
			named,
			afterInit,
			pmHints,
		);
	}

	if (!interactive) {
		const outcome = await executePostScaffold(props, targetDir, {
			yes: true,
			lockAgentSetup: false,
			pm: defaultPm,
			git: false,
			agentSetup: "skip",
			install: props.install === true,
			link: false,
			hasNeonConfig: neonConfig,
			named,
			afterInit,
			pmHints,
		});
		finishPostScaffold({
			heading: "Project scaffolded.",
			template,
			targetDir,
			pm: defaultPm,
			...outcome,
			hasNeonConfig: neonConfig,
			suggestLink: !outcome.linked,
			afterInit: afterInit !== undefined,
			skipPrint: props.skipDoneSummary === true,
		});
		return nestedResult(template, targetDir, neonConfig, outcome);
	}

	let pm: PackageManager = defaultPm;
	const wantInstall =
		props.install !== false &&
		(props.deploy === true || (await confirm(installPrompt(inferred))));
	if (wantInstall) {
		pm = inferred ?? (await selectPackageManager());
	}

	const wantGit =
		props.git &&
		!isGitRepo(targetDir) &&
		(await confirm("Initialize a git repository?"));

	const agentSetup: InitAgentSetup =
		props.agentSetup === false
			? "skip"
			: named.length > 0
				? chooseYesAgentTooling(named).setup
				: await (props.pickAgentSetup ?? pickAgentSetupInteractively)();

	const canLink = props.link && !(neonConfig && !wantInstall);
	if (props.link && !canLink && !afterInit?.link) {
		logSkippedLink(pm);
	}

	const outcome = await executePostScaffold(props, targetDir, {
		yes: false,
		lockAgentSetup: named.length === 0,
		pm,
		git: wantGit,
		agentSetup,
		install: wantInstall,
		link: canLink,
		hasNeonConfig: neonConfig,
		named,
		afterInit,
		pmHints,
	});
	finishPostScaffold({
		heading: "Project scaffolded.",
		template,
		targetDir,
		pm,
		...outcome,
		hasNeonConfig: neonConfig,
		suggestLink: !outcome.linked,
		afterInit: afterInit !== undefined,
		skipPrint: props.skipDoneSummary === true,
	});
	return nestedResult(template, targetDir, neonConfig, outcome);
};

const installPrompt = (inferred: PackageManager | undefined): string =>
	inferred
		? `Install dependencies with ${inferred}?`
		: "Install dependencies?";

const runDefaultSteps = async (
	props: BootstrapProps,
	targetDir: string,
	pm: PackageManager,
	neonConfig: boolean,
	template: BootstrapTemplate,
	named: readonly AgentType[],
	afterInit: InitSetup | undefined,
	pmHints: PackageManagerHints,
): Promise<NestedBootstrapResult> => {
	log.info(
		"Quick start (--default): skipping the template, install, git, and agent pickers. If several organizations or projects exist, link prints IDs and exits.",
	);
	const wantGit = props.git && !isGitRepo(targetDir);
	const agentSetup: InitAgentSetup =
		props.agentSetup === false
			? "skip"
			: named.length > 0
				? chooseYesAgentTooling(named).setup
				: "skills-mcp";
	const outcome = await executePostScaffold(props, targetDir, {
		yes: true,
		lockAgentSetup: false,
		pm,
		git: wantGit,
		agentSetup,
		install: props.install !== false,
		link: props.link,
		hasNeonConfig: neonConfig,
		named,
		afterInit,
		pmHints,
	});
	finishPostScaffold({
		heading: "Project scaffolded.",
		template,
		targetDir,
		pm,
		...outcome,
		hasNeonConfig: neonConfig,
		suggestLink: !outcome.linked,
		afterInit: afterInit !== undefined,
		skipPrint: props.skipDoneSummary === true,
	});
	return nestedResult(template, targetDir, neonConfig, outcome);
};

const executePostScaffold = async (
	props: BootstrapProps,
	targetDir: string,
	choices: {
		yes: boolean;
		lockAgentSetup: boolean;
		pm: PackageManager;
		git: boolean;
		agentSetup: InitAgentSetup;
		install: boolean;
		link: boolean;
		hasNeonConfig: boolean;
		named: readonly AgentType[];
		afterInit: InitSetup | undefined;
		pmHints: PackageManagerHints;
	},
): Promise<{
	installed: boolean;
	envPullPending: boolean;
	installFailed: boolean;
	gitFailed: boolean;
	git: boolean;
	linked: boolean;
	skippedLinkForDeps: boolean;
	agentSetup: InitAgentSetupResult;
	agentsRan: boolean;
	deployed: boolean;
	deployNext?: string;
}> => {
	removeForeignLockfiles(targetDir, choices.pm, choices.pmHints);
	const kids = {
		// Bootstrap's other output (scaffold messages, the done summary) is hardcoded
		// human text regardless of --output; matching that, the tooling step's own
		// result table always renders as a table too, same as when it was a spawned
		// child (which never forwarded --output and so always got the child's default).
		output: "table" as const,
		auth: bootstrapAuth(props, targetDir),
		operations: props.operations,
		...(props.narrate ? { narrate: props.narrate } : {}),
	};
	let installed = false;
	let installFailed = false;
	let gitFailed = false;
	let git = false;
	const initLink = choices.afterInit?.link;
	let linked = initLink !== undefined;
	// Init pulled what its own neon.ts declares; the template's can declare more.
	let envPullPending = linked;
	let skippedLinkForDeps = false;
	let agentSetup: InitAgentSetupResult = choices.agentSetup;
	let agentsRan = false;
	const actions = postScaffoldActions({
		git: choices.git,
		agentSetup: choices.agentSetup,
		install: choices.install,
		link: choices.link,
		hasNeonConfig: choices.hasNeonConfig,
	});
	for (const action of actions) {
		if (action === "git") {
			git = await initGitRepo(targetDir);
			if (!git) {
				gitFailed = true;
				break;
			}
			continue;
		}
		if (action === "agent") {
			agentSetup = await runAgentTooling({
				cwd: targetDir,
				yes: choices.yes,
				...(choices.lockAgentSetup
					? { agentSetup: choices.agentSetup }
					: {}),
				...kids,
				...(choices.named.length > 0 ? { agents: choices.named } : {}),
				...(props.pickAgentSetup
					? { pickAgentSetup: props.pickAgentSetup }
					: {}),
				...(props.hasProjectPlugins
					? { hasProjectPlugins: props.hasProjectPlugins }
					: {}),
				...(props.detectProjectAgents
					? { detectProjectAgents: props.detectProjectAgents }
					: {}),
				...(props.detectAgent
					? { detectAgent: props.detectAgent }
					: {}),
				command: "bootstrap",
			});
			agentsRan = true;
			continue;
		}
		if (action === "install") {
			log.info("Installing dependencies with %s…", choices.pm);
			installed = await runCommand(
				choices.pm,
				installArgs(choices.pm),
				targetDir,
			);
			if (!installed) {
				installFailed = true;
			}
			continue;
		}
		if (action !== "link") {
			const _exhaustive: never = action;
			throw new Error(`Unhandled post-scaffold action: ${_exhaustive}`);
		}
		if (choices.hasNeonConfig && !installed) {
			if (initLink) continue;
			skippedLinkForDeps = true;
			logSkippedLink(choices.pm);
			continue;
		}
		if (initLink) {
			envPullPending = !(await pullEnvForTemplate(props, targetDir, {
				...kids.auth,
				...initLink,
			}));
			continue;
		}
		const acceptedLink =
			choices.yes ||
			props.deploy === true ||
			(await (props.pickLink ?? pickInitLinkInteractively)());
		if (!acceptedLink) {
			continue;
		}
		const linkProject = props.linkProject ?? runAuthenticatedLink;
		const linkProps: InitLinkProps = {
			apiClient: props.apiClient,
			apiKey: props.apiKey,
			apiHost: props.apiHost,
			output: props.output,
			contextFile: projectContextFile(targetDir, props.contextFile),
			yes: choices.yes,
			clear: false,
			checks: true,
			envPull: true,
			config: props.linkNoConfig !== true,
			cwd: targetDir,
			...props.linkInputs,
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
		await linkProject(linkProps);
		linked = true;
	}
	const deploy =
		installFailed || gitFailed
			? { deployed: false }
			: await runDeployStep(props, targetDir, {
					interactive: !choices.yes,
					ready: choices.hasNeonConfig && installed && linked,
					auth: kids.auth,
				});
	return {
		installed,
		envPullPending,
		installFailed,
		gitFailed,
		git,
		linked,
		skippedLinkForDeps,
		agentSetup,
		agentsRan,
		...deploy,
	};
};

/** Returns whether it worked. The app is in place either way, so a failure becomes a next step. */
const pullEnvForTemplate = async (
	props: BootstrapProps,
	targetDir: string,
	target: InitAuthOptions & { projectId: string; branch: string },
): Promise<boolean> => {
	const { pullInitEnv } = await import("../init/auth.js");
	try {
		await pullInitEnv({ ...target, output: props.output, cwd: targetDir });
		return true;
	} catch (error) {
		log.warning(
			"Pulling the branch's environment variables failed: %s",
			error instanceof Error ? error.message : String(error),
		);
		return false;
	}
};

/**
 * `--deploy` installs and links without asking, so flags that skip those steps contradict
 * it. Outside a terminal, only `-y` runs the link step.
 */
const assertDeployable = (
	props: BootstrapProps,
	interactive: boolean,
): void => {
	if (props.install === false || props.link === false) {
		throw new BootstrapInputError(
			"--deploy needs installed dependencies and a linked project. Remove --no-install and --no-link.",
			"DEPLOY_NEEDS_INSTALL_AND_LINK",
		);
	}
	if (!interactive && !props.default) {
		throw new BootstrapInputError(
			"No interactive terminal. --deploy needs --default (-y).",
			"DEPLOY_NEEDS_DEFAULT",
		);
	}
};

/**
 * The last step. `--deploy` always deploys and lets `neon deploy` report unset env. Otherwise
 * a linked, installed template with neon.ts is offered a deploy in a terminal once every
 * function env var it reads is set; when some are not, the done summary names them.
 */
const runDeployStep = async (
	props: BootstrapProps,
	targetDir: string,
	input: { interactive: boolean; ready: boolean; auth: InitAuthOptions },
): Promise<{ deployed: boolean; deployNext?: string }> => {
	if (!props.deploy && !input.ready) {
		return { deployed: false };
	}
	const envFile = resolveEnvFilePath({
		cwd: targetDir,
		contextFile: input.auth.contextFile,
	});
	const envFileName = relative(targetDir, envFile);
	const deployWithEnv = `${getCliName()} deploy --env ${envFileName}`;
	// Link's env pull can fail and leave no env file; `neon deploy --env` refuses a missing one.
	const deployCommand = existsSync(envFile)
		? deployWithEnv
		: `${getCliName()} deploy`;
	// Loaded only here: it pulls in `config apply` and the neon.ts loader.
	const { deployInitProject, missingDeployEnv } = await import(
		"../init/deploy.js"
	);
	const options: InitDeployOptions = {
		...input.auth,
		cwd: targetDir,
		envFile,
	};
	if (!props.deploy) {
		const missing = await missingDeployEnv(options);
		if (missing.length > 0) {
			return {
				deployed: false,
				deployNext: `Set ${missing.join(", ")} in ${envFileName}, then run \`${deployWithEnv}\``,
			};
		}
		if (
			!input.interactive ||
			!(await confirm("Deploy this project to Neon now?"))
		) {
			return { deployed: false, deployNext: deployCommand };
		}
	}
	log.info("Deploying with `%s`…", deployCommand);
	await (props.deployProject ?? deployInitProject)(options);
	return { deployed: true };
};

const isGitRepo = (dir: string): boolean => existsSync(join(dir, ".git"));

// Config filenames the runtime loads (mirrors @neon/config). A scaffold
// that ships one makes `neon link`'s env pull evaluate it — which needs deps.
const NEON_CONFIG_FILENAMES = ["neon.ts", "neon.mts", "neon.js", "neon.mjs"];

const hasNeonConfig = (dir: string): boolean =>
	NEON_CONFIG_FILENAMES.some((name) => existsSync(join(dir, name)));

const logSkippedLink = (pm: PackageManager): void => {
	log.info(
		`Skipping the Neon link step: \`${getCliName()} link\` reads this project's neon.ts ` +
			`to pull env vars, which needs its dependencies. Run \`${formatInstallCommand(pm)}\`, ` +
			`then \`${getCliName()} link\`.`,
	);
};

/**
 * plugins/skills need no Neon auth at all; mcp resolves it itself, in-process, exactly as
 * the standalone `neon mcp` does (see `init/auth.ts`) — this is that shared context.
 */
const bootstrapAuth = (
	props: BootstrapProps,
	targetDir: string,
): InitAuthOptions => ({
	apiClient: props.apiClient,
	apiKey: props.apiKey,
	apiHost: props.apiHost,
	contextFile: projectContextFile(targetDir, props.contextFile),
	...(props.configDir ? { configDir: props.configDir } : {}),
	...(props.profile ? { profile: props.profile } : {}),
	...(props.oauthHost ? { oauthHost: props.oauthHost } : {}),
	...(props.clientId ? { clientId: props.clientId } : {}),
	...(props.forceAuth !== undefined ? { forceAuth: props.forceAuth } : {}),
	...(props.allowUnsafeTls !== undefined
		? { allowUnsafeTls: props.allowUnsafeTls }
		: {}),
});

/**
 * Initialize a git repository in the scaffolded directory. Just `git init` — we
 * deliberately don't auto-commit, both to avoid failing on a machine with no
 * git identity configured and to leave the first commit to the user.
 */
const initGitRepo = async (dir: string): Promise<boolean> =>
	runCommand("git", ["init"], dir);

const confirm = async (message: string): Promise<boolean> => {
	const { value } = await prompts({
		onState: onPromptState,
		type: "confirm",
		name: "value",
		message,
		initial: true,
	});
	return value === true;
};

/**
 * Ask which package manager to install with when we couldn't infer one from the
 * invocation. Offers the managers actually installed (npm preselected); with
 * one or none installed there's nothing to choose, so it returns that one (or
 * npm) without prompting. A cancelled prompt falls back to npm.
 */
const selectPackageManager = async (): Promise<PackageManager> => {
	const installed = installedPackageManagers();
	if (installed.length <= 1) {
		return installed[0] ?? "npm";
	}
	const { pm } = await prompts({
		onState: onPromptState,
		type: "select",
		name: "pm",
		message: "Which package manager should we use?",
		choices: installed.map((manager) => ({
			title: manager,
			value: manager,
		})),
		initial: Math.max(0, installed.indexOf("npm")),
	});
	return pm ?? "npm";
};

const printScaffolded = (
	template: BootstrapTemplate,
	targetDir: string,
): void => {
	log.info(
		'Scaffolded "%s" into %s.',
		template.title,
		isCurrentDir(targetDir)
			? "the current directory"
			: displayDir(targetDir),
	);
};

const printDoneSummary = (input: {
	heading: string;
	template: BootstrapTemplate;
	targetDir: string;
	pm: PackageManager;
	installed: boolean;
	installFailed: boolean;
	gitFailed: boolean;
	git: boolean;
	agentSetup: InitAgentSetupResult;
	agentsRan: boolean;
	linked: boolean;
	skippedLinkForDeps: boolean;
	suggestLink: boolean;
	hasNeonConfig: boolean;
	/** Bootstrap continued in a directory `neon init` had set up. */
	afterInit: boolean;
	envPullPending: boolean;
	deployed: boolean;
	deployNext?: string;
}): void => {
	const unfinished = input.installFailed || input.gitFailed;
	const heading = unfinished ? "Setup did not finish." : input.heading;
	const deps = input.installFailed
		? "install failed"
		: input.installed
			? `installed with ${input.pm}`
			: "skipped";
	const git = input.gitFailed
		? "init failed"
		: input.git
			? "initialized"
			: "skipped";
	const project = input.linked
		? "linked"
		: input.skippedLinkForDeps
			? "skipped (needs dependencies)"
			: "not linked";
	const next: string[] = [];
	if (!isCurrentDir(input.targetDir)) {
		next.push(`cd ${displayDir(input.targetDir)}`);
	}
	if (!input.installed) {
		next.push(formatInstallCommand(input.pm));
	}
	if (input.suggestLink) {
		next.push(`${getCliName()} link`);
	}
	if (input.envPullPending) {
		next.push(`${getCliName()} env pull`);
	}
	const setup = experimentalEnabled()
		? formatScriptCommand(input.pm, input.targetDir, "setup")
		: undefined;
	if (setup) {
		// It prepares what a deploy needs, and the README covers the deploy.
		next.push(setup);
	} else if (input.deployNext) {
		next.push(input.deployNext);
	}
	if (!unfinished) {
		next.push("See the README to run it.");
	}
	printInitDone(
		formatInitDone({
			heading,
			rows: [
				{ label: "Template", value: input.template.title },
				{ label: "Directory", value: displayDir(input.targetDir) },
				{ label: "Dependencies", value: deps },
				{ label: "Git", value: git },
				{
					label: "Agents",
					value:
						input.afterInit && !input.agentsRan
							? "unchanged since neon init"
							: agentSetupDoneLabel({
									setup: input.agentSetup,
									ran: input.agentsRan,
								}),
				},
				{ label: "Project", value: project },
				...(input.hasNeonConfig
					? [
							{
								label: "Deploy",
								value: input.deployed
									? "deployed"
									: "not deployed",
							},
						]
					: []),
			],
			next,
		}),
	);
};

const finishPostScaffold = (
	input: Parameters<typeof printDoneSummary>[0] & { skipPrint?: boolean },
): void => {
	if (!input.skipPrint) {
		printDoneSummary(input);
	}
	if (input.installFailed || input.gitFailed) {
		throw new Error("Setup did not finish.");
	}
};

// ----------------------------------------------------------------------------
// Path display helpers
// ----------------------------------------------------------------------------

const isCurrentDir = (targetDir: string): boolean =>
	relative(process.cwd(), targetDir) === "";

/**
 * The path to show the user: the bare relative path for the common
 * `bootstrap my-app` case, the absolute path when the target sits outside the
 * cwd (a deep `../../..` is noise), and "." for the current directory.
 */
const displayDir = (targetDir: string): string => {
	const rel = relative(process.cwd(), targetDir);
	if (rel === "") {
		return ".";
	}
	return rel.startsWith("..") ? targetDir : rel;
};

const onPromptState = (state: {
	value: InitialReturnValue;
	aborted: boolean;
	exited: boolean;
}) => {
	if (state.aborted) {
		process.stdout.write("\x1B[?25h");
		process.stdout.write("\n");
		process.exit(1);
	}
};
