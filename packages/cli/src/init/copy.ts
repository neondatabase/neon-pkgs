import { formatWait } from "../auth_context.js";
import {
	pluginsCommandProblemText,
	type UnusablePluginsCommand,
} from "../plugins/targets.js";
import { getCliName } from "../utils/cli_name.js";

export const INIT_SUBTITLE =
	"Set up coding agents and this directory for Neon.";

export const APP_MESSAGE = "This directory is empty. What do you want to do?";
export const APP_CREATE_TITLE = "Create a full-stack app";
export const APP_CREATE_DESCRIPTION =
	"Copy a starter app into this directory, then install it and link a project.";
export const APP_SKIP_TITLE = "Only set up Neon here";
export const APP_SKIP_DESCRIPTION =
	"Set up coding agents, link a project, and add neon.ts, without app files.";

export const MODE_MESSAGE = "How would you like to set up Neon?";
export const MODE_RECOMMENDED_TITLE = "Recommended setup";
export const MODE_RECOMMENDED_DESCRIPTION =
	"Set up detected agents, link a project, and add neon.ts in this directory.";
export const MODE_CUSTOM_TITLE = "Custom setup";
export const MODE_CUSTOM_DESCRIPTION =
	"Choose agent tooling, project setup, and the services declared in neon.ts.";

export const AGENT_SETUP_MESSAGE =
	"How should Neon be added to your coding agents?";
export const AGENT_SETUP_PLUGIN_TITLE = "Neon plugin";
export const AGENT_SETUP_PLUGIN_DESCRIPTION =
	"Install Neon skills and the MCP server together.";
export const AGENT_SETUP_SKILLS_TITLE = "Skills and MCP separately";
export const AGENT_SETUP_SKILLS_DESCRIPTION =
	"Install Neon skills and configure the MCP server as separate steps.";
export const AGENT_SETUP_SKIP_TITLE = "Skip agent setup";
export const AGENT_SETUP_SKIP_DESCRIPTION =
	"Continue to project setup without changing agent configuration.";

export const AGENT_PICKER_MESSAGE =
	"Which coding agents should receive Neon tooling? (space to toggle, enter to confirm)";
export const AGENT_DETECTED_DESCRIPTION =
	"Detected on this machine or in this directory.";
export const AGENT_OTHER_DESCRIPTION = "Install for this agent.";
export const agentUnusableCommandDescription = (
	row: UnusablePluginsCommand,
): string =>
	`Detected, but "${row.command.name}" ${pluginsCommandProblemText(row)}. Its plugin cannot install.`;
export const AGENT_PLUGIN_SKIP_MESSAGE =
	"No agents selected. Continue without installing the Neon plugin?";
export const AGENT_SKILLS_PICKER_MESSAGE =
	"Which coding agents should receive Neon skills? (space to toggle, enter to confirm)";
export const AGENT_MCP_PICKER_MESSAGE =
	"Which coding agents should receive the Neon MCP server? (space to toggle, enter to confirm)";
export const AGENT_SKILLS_SKIP_MESSAGE =
	"No agents selected. Continue without installing Neon skills?";
export const AGENT_MCP_SKIP_MESSAGE =
	"No agents selected. Continue without configuring the Neon MCP server?";

export const SKILLS_PICKER_MESSAGE =
	"Which Neon skills should be installed? (space to toggle, enter to confirm)";

export const MCP_SCOPE_MESSAGE =
	"Where should the Neon MCP server be configured?";
export const MCP_SCOPE_GLOBAL_TITLE = "User configuration";
export const MCP_SCOPE_GLOBAL_DESCRIPTION =
	"Make the MCP server available across projects.";
export const MCP_SCOPE_PROJECT_TITLE = "This directory";
export const MCP_SCOPE_PROJECT_DESCRIPTION =
	"Add the MCP server to this project's agent configuration.";

export const MCP_AUTH_MESSAGE =
	"How should the MCP server authenticate to Neon?";
export const MCP_AUTH_OAUTH_TITLE = "Sign in from the coding agent";
export const MCP_AUTH_OAUTH_DESCRIPTION =
	"Configure OAuth. The agent asks you to sign in on first use.";
export const MCP_AUTH_API_KEY_TITLE = "Use a Neon API key";
export const MCP_AUTH_API_KEY_DESCRIPTION =
	"Reuse an existing MCP key or create a key after CLI authentication.";

export const CLAIMABLE_MCP_API_KEY =
	"Claimable project setup cannot create an account API key for MCP. Use --mcp-auth oauth.";
export const CLAIMABLE_NO_LINK =
	"--claimable cannot be combined with --no-link.";
export const CLAIMABLE_ACCOUNT_FLAGS =
	"--claimable cannot be combined with --org-id, --project-id, or --branch.";
export const CLAIMABLE_ALREADY_LINKED =
	"--claimable cannot run in a directory that is already linked. Omit --claimable, or unlink first.";

export const PROJECT_SETUP_MESSAGE =
	"How would you like to get a Neon project?";
export const PROJECT_SETUP_LINK_TITLE = "Sign in to Neon";
export const PROJECT_SETUP_LINK_DESCRIPTION =
	"Link an existing project or create a new one in your account.";
export const PROJECT_SETUP_CLAIMABLE_TITLE = "Create a claimable project";
export const PROJECT_SETUP_CLAIMABLE_DESCRIPTION =
	"Start without an account. The project expires in 72 hours unless claimed.";

export const CONFIG_CONFIRM_HINT =
	"Declare Neon services in a file you can review before deploying.";
export const CONFIG_CONFIRM_MESSAGE = "Create neon.ts in this directory?";

export const SERVICES_HINT =
	"Leave the optional services unselected for the default neon.ts.";
export const SERVICES_MESSAGE =
	"Which services should neon.ts declare? (space to toggle, enter to confirm)";

export const PACKAGE_MANAGER_MESSAGE =
	"Which package manager should install the Neon dependencies?";

export const NO_AGENTS_FALLBACK_STATUS =
	"No coding agents detected. Installing the default Neon skills for Cursor and Codex in this directory.";

export const NO_AGENT_SETUP_CONFLICT =
	"--no-agent-setup cannot be combined with --agent, --skill, or MCP flags.";

export const INIT_NEEDS_YES =
	"No interactive terminal. Re-run with -y to set up this directory with Recommended defaults: `neon init -y`. To pick each step instead, run `neon init` in a terminal, or see `neon init --help` for the flag that sets each step.";

export const nonTtyLinkNeedsAuth = (guidance: string): string =>
	`No interactive terminal. Authenticate, then re-run, or pass --claimable.\n${guidance}`;

export const expiredSessionWarning = (profile: string): string =>
	`The stored Neon session for profile "${profile}" has expired and cannot be refreshed.`;

export const MCP_OAUTH_FALLBACK =
	"This CLI credential cannot mint an API key for the Neon MCP server. Configuring it with OAuth instead.";

export const MCP_SCOPED_NEEDS_PROJECT =
	"--mcp-project-scoped requires a linked project. Link a project first, or omit --mcp-project-scoped.";

export const namedAgentsUnavailable = (ids: readonly string[]): string =>
	`--agent ${ids.join(", ")} cannot install this tooling. Pass agents that support it, or omit --agent.`;

export const mcpConfigLocationUnavailable = (
	ids: readonly string[],
	location: "global" | "project",
): string =>
	location === "project"
		? `--agent ${ids.join(", ")} cannot install project-level MCP config. Use --mcp-config-location global, or choose an agent that supports project config.`
		: `--agent ${ids.join(", ")} cannot install global MCP config. Choose an agent that supports global config.`;

export const mcpConfigLocationSkipped = (
	ids: readonly string[],
	location: "global" | "project",
): string => {
	const subject = ids.length === 1 ? "that agent does" : "those agents do";
	const skills = ids.length === 1 ? "Its skills" : "Their skills";
	const target = ids.length === 1 ? "it" : "them";
	return location === "project"
		? `Skipped project-level MCP config for ${ids.join(", ")} because ${subject} not support it. ${skills} will still be installed. Use --mcp-config-location global to configure MCP for ${target}.`
		: `Skipped global MCP config for ${ids.join(", ")} because ${subject} not support it. ${skills} will still be installed.`;
};

export const NON_TTY_AGENT_SETUP =
	"No interactive terminal. Pass -y for Recommended, or pass --skill, --mcp-auth, --agent, or --no-agent-setup.";

export const HEADING_COMPLETE = "Neon setup complete.";
export const HEADING_PENDING = "Neon setup needs a next step.";
export const HEADING_FAILED = "Neon setup failed.";
export const HEADING_CANCELLED = "Neon setup cancelled.";

export const CANCELLED_BODY =
	"Changes completed before cancellation were kept.";

export const PROGRESS = {
	plugins: "Installing the Neon plugin...",
	skills: "Installing Neon skills...",
	mcp: "Configuring the Neon MCP server...",
	auth: "Signing in to Neon...",
	link: "Linking a Neon project...",
	claim: "Creating a claimable project...",
	config: "Creating neon.ts...",
	install: (pm: string): string =>
		`Installing Neon dependencies with ${pm}...`,
	env: "Pulling Neon environment variables...",
} as const;

/**
 * `guidance` is `signInGuidance` for this environment without Claimable Neon, which init
 * offers in its own block. `deferred` is true when init was given link flags, so `link`
 * carries them.
 */
export const unattendedUnauthedNext = (input: {
	guidance: string;
	link: string;
	deferred: boolean;
	/** The `claim create` command to offer; omitted leaves Claimable Neon out. */
	claimCreate?: string;
}): string[] => {
	const signIn = input.guidance.split("\n");
	const claimable =
		input.claimCreate !== undefined
			? [
					"",
					"Or create a claimable project without an account. It expires in 72 hours unless claimed.",
					input.claimCreate,
				]
			: [];
	if (input.deferred) {
		return [
			"Authenticate the CLI, then link the project.",
			...signIn,
			input.link,
			...claimable,
		];
	}
	return [
		"Link a project with a Neon account and an authenticated CLI.",
		"Sign up: https://neon.com/signup",
		...signIn,
		"Then link a project:",
		input.link,
		...claimable,
	];
};

export const signInStoppedNext = (
	stopped: "timed-out" | "failed",
	seconds: number,
): string =>
	stopped === "timed-out"
		? `The browser sign-in was not approved within ${formatWait(seconds)}. Authenticate another way, or sign in again when the user can approve it.`
		: "The browser sign-in failed. Authenticate another way, or sign in again.";

export const PROJECT_PINNED_OFFLINE = "linked, not verified";

export const offlinePinNext = (input: {
	guidance: string;
	envPull?: string;
}): string[] => [
	"The link was written without contacting Neon. Authenticate to use it:",
	...input.guidance.split("\n"),
	...(input.envPull !== undefined
		? ["Then pull the branch's environment variables:", input.envPull]
		: []),
];

export const skippedLinkNext = (): string[] => [
	"To connect this directory to a Neon project:",
	`${getCliName()} link`,
];

/** Init has written files here by now, and bootstrap refuses a directory that is not empty. */
export const createAppNext = (): string[] => [
	"To create a full-stack app in a new directory:",
	`${getCliName()} bootstrap my-app --template app`,
];

export const newConfigNext = (input: {
	skills: boolean;
	functions: boolean;
}): string[] => [
	"Preview the changes:",
	`${getCliName()} config plan`,
	"",
	"Deploy to your Neon project:",
	`${getCliName()} deploy`,
	"",
	"Optional, once deployed:",
	...(input.functions
		? ["Run Neon Functions locally:", `${getCliName()} dev`, ""]
		: []),
	"Work on a development branch created from neon.ts:",
	`${getCliName()} checkout dev --create`,
	...(input.skills
		? [
				"",
				"Set up the services declared in neon.ts with your coding agent. The Neon agent skills cover best practices for each one.",
			]
		: []),
];

export const configInitNext = (): string[] => [
	"Declare this project's Neon services as code in neon.ts:",
	`${getCliName()} config init`,
];

export const existingConfigNext = (): string[] => [
	"The existing Neon config was preserved. Refresh environment variables when its declared services are available:",
	`${getCliName()} env pull`,
];

export const claimableNext = (expiresAt: string): string[] => [
	`This project expires at ${expiresAt}.`,
	"To keep it, open the claim flow and sign in to Neon:",
	`${getCliName()} claim accept`,
];

export const claimableThenServicesNext = (expiresAt: string): string[] => [
	...claimableNext(expiresAt),
	"",
	"After claiming the project, review neon.ts and preview the changes:",
	`${getCliName()} config plan`,
	"",
	"Deploy to your Neon project:",
	`${getCliName()} deploy`,
	"",
	"Refresh local environment variables:",
	`${getCliName()} env pull`,
];

export const installFailedNext = (
	command: string,
	envPull: boolean,
	reason: string,
	hint?: string,
): { heading: string; body: string; next: string[] } => ({
	heading: HEADING_FAILED,
	body: reason,
	next: [
		...(hint ? [hint] : []),
		"Install the dependencies, then run neon init again:",
		command,
		...(envPull
			? [
					"",
					"Then pull the branch's environment variables:",
					`${getCliName()} env pull`,
				]
			: []),
	],
});

export const MCP_API_KEY_NEEDS_AUTH =
	"API-key MCP setup needs a Neon credential to mint the key. Sign in with `neon login` or pass a personal API key.";

export type McpKeyFailure = "cannot-mint" | "signed-out";

/** `mcp` is the `neon mcp` invocation without an auth flag. */
export const mcpKeyFailedNext = (
	reason: McpKeyFailure,
	mcp: string,
): string[] => [
	reason === "cannot-mint"
		? "The Neon MCP server was not configured: this CLI credential cannot mint its API key."
		: "The Neon MCP server was not configured: minting its API key needs a signed-in CLI.",
	"Configure it with a personal API key:",
	`${mcp} --api-key <personal-api-key>`,
	"",
	"Or with OAuth:",
	`${mcp} --oauth`,
];

export const AGENTS_NOT_INSTALLED = "not installed";

const TOOLING_FAILED: Record<"plugins" | "skills" | "mcp", string> = {
	plugins: "The Neon plugin was not installed. Retry with:",
	skills: "Neon skills were not installed. Retry with:",
	mcp: "The Neon MCP server was not configured. Retry with:",
};

// GIT_NOT_FOUND also covers a git on PATH that fails to run, such as the macOS Command Line Tools shim.
const TOOLING_FAILED_GIT: Record<"plugins" | "skills", string> = {
	plugins:
		"The Neon plugin was not installed because Git is missing or does not run. Set up Git, then retry with:",
	skills: "Neon skills were not installed because Git is missing or does not run. Set up Git, then retry with:",
};

/** `mcpWithoutGit` is a `neon mcp` command for the agents whose plugin needed Git. */
export const toolingFailedNext = (
	failures: readonly {
		kind: "plugins" | "skills" | "mcp";
		command: string;
		needsGit: boolean;
	}[],
	mcpWithoutGit?: string,
): string[] => [
	...failures.flatMap((failure, index) => [
		...(index > 0 ? [""] : []),
		failure.needsGit && failure.kind !== "mcp"
			? TOOLING_FAILED_GIT[failure.kind]
			: TOOLING_FAILED[failure.kind],
		failure.command,
	]),
	...(mcpWithoutGit === undefined
		? []
		: [
				"",
				"Without Git, configure only the Neon MCP server:",
				mcpWithoutGit,
			]),
];

export const skillsNeedNodeNext = (input: {
	required: string;
	found: string;
	command: string;
}): string[] => [
	`Neon skills need Node.js ${input.required} or newer, and this is Node.js ${input.found.replace(/^v/, "")}. Upgrade Node.js, then install them:`,
	input.command,
];

export const mcpAfterLinkNext = (mcp: string): string[] => [
	"Then configure the Neon MCP server for that project:",
	mcp,
];

export const envPullFailedNext = (): {
	heading: string;
	body: string;
	next: string[];
} => ({
	heading: HEADING_FAILED,
	body: "The project is linked, but its environment variables could not be pulled.",
	next: ["Resolve the error above, then retry:", `${getCliName()} env pull`],
});

export type InitOutcomeKind = "success" | "pending" | "error" | "aborted";

export const headingForOutcome = (outcome: InitOutcomeKind): string => {
	switch (outcome) {
		case "success":
			return HEADING_COMPLETE;
		case "pending":
			return HEADING_PENDING;
		case "error":
			return HEADING_FAILED;
		case "aborted":
			return HEADING_CANCELLED;
		default: {
			const _exhaustive: never = outcome;
			return _exhaustive;
		}
	}
};
