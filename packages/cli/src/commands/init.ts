import type yargs from "yargs";
import { initPluginAgents, initSkillsMcpAgents } from "../init/plan.js";
import { type InitProps, runInit } from "../init/run.js";
import { NEON_SERVICES, servicesOption } from "../neon_services.js";
import { listSkillIds } from "../skills/catalog.js";
import { coerceAgentFlag } from "../utils/agent_flag.js";
import { getCliName } from "../utils/cli_name.js";
import { helpCsv, helpEpilogue } from "../utils/help_text.js";
import { pgVersionOption } from "./projects.js";

export type { InitProps };

export const command = "init";
export const describe =
	"Set up coding agents and this directory for Neon. -y is Recommended. -y with Custom flags applies those answers without prompts.";

const removedProtocol = () =>
	`\`${getCliName()} init --data\` was removed. Run \`${getCliName()} init\` or \`${getCliName()} init -y\`.`;

export const builder = (yargs: yargs.Argv) =>
	yargs
		.usage("$0 init [options]")
		.option("context-file", {
			hidden: true,
			type: "string",
			// Init sets up the directory it runs in, so a parent's .neon never applies.
			default: ".neon",
		})
		.option("yes", {
			alias: "y",
			type: "boolean",
			default: false,
			describe:
				"Skip prompts. Alone: Recommended (detected agents, link when authenticated, neon.ts). With --skill, MCP flags, --no-agent-setup, or --claimable: Custom using those flags",
		})
		.option("agent-setup", {
			type: "boolean",
			default: true,
			describe:
				"Install Neon into coding agents. Use --no-agent-setup to skip. Plugin vs skills is inferred from --skill and MCP flags",
		})
		.option("claimable", {
			type: "boolean",
			default: false,
			describe:
				"Create a claimable project that expires in 72 hours unless claimed. Selects Custom",
		})
		.option("package-manager", {
			type: "string",
			choices: ["npm", "pnpm", "yarn", "bun"] as const,
			describe:
				"Package manager for neon.ts dependencies. -y uses this without asking. Custom asks only when none is detected",
		})
		.option("link", {
			type: "boolean",
			default: true,
			describe:
				"Link a Neon project during setup. Use --no-link to skip without being asked",
		})
		.option("config", {
			type: "boolean",
			describe:
				"Create neon.ts after linking: from the branch's services when init links an existing project, otherwise the starter policy. Use --no-config to skip. Omitted in Custom: you will be asked",
		})
		.option(
			"services",
			servicesOption({
				key: "services",
				allowed: NEON_SERVICES,
				describe: "Services to declare in neon.ts",
				also:
					"postgres alone writes the starter policy; every branch has Postgres. " +
					"data-api also declares auth unless the linked branch's Data API already uses an external identity provider. " +
					"Implies creating neon.ts. Cannot be combined with --no-config.",
			}),
		)
		.option("org-id", {
			describe: "Forwarded to link: organization ID to link to",
			type: "string",
		})
		.option("project-id", {
			describe: "Forwarded to link: existing project ID to link to",
			type: "string",
		})
		.option("project-name", {
			describe:
				"Name for a new project, forwarded to link or to the claimable project",
			type: "string",
		})
		.option("region-id", {
			describe:
				"Region for a new project, forwarded to link or to the claimable project",
			type: "string",
		})
		.option("pg-version", {
			...pgVersionOption,
			describe: `${pgVersionOption.describe} For new projects in a Neon account. Sign in and pass --project-name and --region-id for unattended setup`,
		})
		.option("branch", {
			alias: "branch-id",
			describe: "Forwarded to link: branch name or ID to pin",
			type: "string",
		})
		.option("agent", {
			alias: "a",
			type: "array",
			string: true,
			describe:
				"Coding agent to install into (repeatable). Skips agent selection. Values listed below",
			coerce: coerceAgentFlag,
		})
		.option("skill", {
			type: "array",
			string: true,
			describe:
				"Neon skill to install (repeatable). Selects skills setup (not the plugin) and skips the skills picker. With MCP flags, also configures MCP. Values listed below",
		})
		.option("mcp-config-location", {
			type: "string",
			choices: ["global", "project"] as const,
			describe:
				"Where to configure the Neon MCP server: global (user config, same as neon mcp) or project (this directory, same as neon mcp --project). Selects skills and MCP setup",
		})
		.option("mcp-auth", {
			type: "string",
			choices: ["oauth", "api-key"] as const,
			describe:
				"MCP authentication. Selects skills and MCP setup. oauth is neon mcp --oauth. api-key mints a key, which needs neon login or a personal API key: with an organization or project-scoped key and no Neon MCP key already configured, init skips MCP and exits 1. Omit it to fall back to oauth when no key can be minted",
		})
		.option("mcp-project-scoped", {
			type: "boolean",
			default: false,
			describe:
				"Limit MCP tools to the linked project, same as neon mcp --project-id. Selects skills and MCP setup",
		})
		.option("data", {
			hidden: true,
			type: "string",
		})
		.option("output", {
			alias: "o",
			hidden: true,
			describe:
				"Not supported; the commands init runs print their own output",
		})
		.example("$0 init", "Recommended or Custom setup")
		.example("$0 init -y", "Recommended setup without prompts")
		.example(
			"$0 init -y --org-id org-… --project-name my-app --region-id aws-us-east-2 --pg-version 18",
			"Create and link a new project on PostgreSQL 18",
		)
		.example(
			"$0 init -y --skill neon --mcp-auth oauth --mcp-config-location project",
			"Custom: those skills and MCP, Recommended defaults for the rest",
		)
		.example(
			"$0 init --no-agent-setup --claimable",
			"Skip agent setup and create a claimable project",
		)
		.example(
			"$0 init --agent cursor --agent claude-code",
			"Skip agent selection; install tooling for those agents",
		)
		.epilogue(
			helpEpilogue(
				"Recommended setup installs tooling for detected coding agents, links a Neon project when the CLI is authenticated, the session is interactive, or a coding agent runs -y on this machine, and writes neon.ts: from the branch's current services when it links an existing project, otherwise the starter policy.",
				"init sets up the current directory in place. It does not scaffold starter files.",
				"-y alone is Recommended. -y with --skill, MCP flags, --no-agent-setup, or --claimable is Custom: those flags, Recommended defaults for unanswered questions. Without credentials, -y signs in with the browser only when a coding agent runs it on this machine outside CI; otherwise it prints how to authenticate and leaves linking as a next step.",
				"--skill selects skills (not the plugin). MCP flags select skills and MCP. --no-agent-setup skips agent setup. --agent without those flags installs the plugin (and skills/MCP for agents the plugin cannot cover).",
				"Without a TTY, pass -y or enough flags to answer every question.",
				"--agent / -a is forwarded to plugins, or to skills and mcp. It skips agent selection, including with -y.",
				helpCsv("Plugin agents", initPluginAgents()),
				helpCsv("Skills and MCP agents", initSkillsMcpAgents()),
				helpCsv("Skills", listSkillIds()),
			),
		)
		.check((argv) => {
			if (argv.data !== undefined) {
				throw new Error(removedProtocol());
			}
			if (
				argv.help !== true &&
				(argv.output === "json" || argv.output === "yaml")
			) {
				throw new Error(
					`\`${getCliName()} init\` does not support --output. The commands it runs print their own output.`,
				);
			}
			return true;
		})
		.strict();

export const handler = async (props: InitProps) => {
	await runInit(props);
};
