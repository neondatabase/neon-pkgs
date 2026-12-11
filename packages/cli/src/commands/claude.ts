import type yargs from "yargs";
import { DEFAULT_TOKEN_TTL } from "../claude/gateway.js";
import { DEFAULT_ROUTER_NAME } from "../claude/routing.js";
import { type ClaudeProps, runClaude } from "../claude/run.js";
import { DEFAULT_MODEL } from "../claude/settings.js";
import { fillSingleProject } from "../utils/enrichers.js";

export const command = "claude";
export const describe = "Launch Claude Code on the branch's Neon AI Gateway";
export const builder = (argv: yargs.Argv) =>
	argv
		.usage("$0 claude [options] [-- claude-args]")
		.example(
			"$0 claude",
			"Start Claude Code on the default branch's gateway",
		)
		.example(
			'$0 claude --branch dev -- -p "Explain this repo"',
			"Run one prompt on the dev branch's gateway",
		)
		.example(
			"$0 claude --smart-routing",
			"Route subagents to models picked by the gateway's router",
		)
		.options({
			"project-id": {
				describe: "Project ID (default: .neon, else NEON_PROJECT_ID)",
				type: "string",
			},
			branch: {
				describe: "Branch ID or name. Defaults to the default branch",
				type: "string",
			},
			model: {
				describe: "Neon model id Claude Code starts with",
				type: "string",
				default: DEFAULT_MODEL,
			},
			"token-ttl": {
				describe:
					"How long the launch's gateway credential lives, like 30m, 12h, or 7d (2 minutes to 365 days)",
				type: "string",
				default: DEFAULT_TOKEN_TTL,
			},
			"gateway-url": {
				describe:
					"AI Gateway base URL, instead of the branch's (default: NEON_AI_GATEWAY_BASE_URL)",
				type: "string",
			},
			"claude-bin": {
				describe:
					"Path to the Claude Code binary (default: claude on PATH)",
				type: "string",
			},
			"smart-routing": {
				describe:
					"Run each general-purpose subagent on a model the gateway's router picks for its task",
				type: "boolean",
				default: false,
			},
			"router-name": {
				describe: "Router to ask with --smart-routing",
				type: "string",
				default: DEFAULT_ROUTER_NAME,
			},
		})
		.middleware(fillSingleProject as any);

export const handler = async (props: ClaudeProps) => {
	process.exit(await runClaude(props));
};
