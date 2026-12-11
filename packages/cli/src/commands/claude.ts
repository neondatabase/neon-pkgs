import type yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { DEFAULT_TOKEN_TTL } from "../claude/gateway.js";
import { DEFAULT_ROUTER_NAME } from "../claude/routing.js";
import { type ClaudeProps, runClaude } from "../claude/run.js";
import { DEFAULT_MODEL } from "../claude/settings.js";
import { fillSingleProject } from "../utils/enrichers.js";
import { declaredOptions } from "../utils/repeated_flags.js";

const AFTER_DASHES = "Pass Claude Code arguments after `--`";

/** How the user typed an unknown key: `-c` for one letter, else `--name`. */
const spelled = (key: string) => (key.length === 1 ? `-${key}` : `--${key}`);

const toKebab = (key: string) =>
	key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** Whether the user typed `key` before `--`, rather than a middleware adding it. */
const typed = (key: string, raw: readonly string[]) => {
	const name = toKebab(key);
	return raw.some(
		(token) =>
			token === `--${name}` ||
			token.startsWith(`--${name}=`) ||
			token === `--no-${name}` ||
			(name.length === 1 &&
				/^-[^-]/.test(token) &&
				token.slice(1).split("=")[0].includes(name)),
	);
};

/**
 * Claude Code's own flags and prompt text belong after `--`; typed before it, yargs would take
 * them as unknown options and drop them silently. The error names unknown options but never
 * repeats positional text, which is often a prompt.
 */
const rejectClaudeArgsBeforeDashes =
	(
		cli: yargs.Argv,
		argvTokens: () => string[] = () => hideBin(process.argv),
	) =>
	(argv: Record<string, unknown>): true => {
		const tokens = argvTokens();
		const dashes = tokens.indexOf("--");
		const raw = dashes === -1 ? tokens : tokens.slice(0, dashes);
		const options = declaredOptions(cli);
		const known = new Set([
			"_",
			"$0",
			"--",
			...Object.keys(options.key),
			...Object.entries(options.alias).flatMap(([key, aliases]) => [
				key,
				...aliases,
			]),
		]);
		const unknown = Object.keys(argv).filter(
			(key) =>
				!known.has(key) && !known.has(toKebab(key)) && typed(key, raw),
		);
		// yargs adds a camelCase twin for every dashed key; report the dashed one only.
		const reported = unknown.filter(
			(key) => !(key !== toKebab(key) && unknown.includes(toKebab(key))),
		);
		if (reported.length > 0) {
			const names = reported.map(spelled).join(" ");
			throw new Error(
				`neon claude does not take ${names}. ${AFTER_DASHES}, for example: neon claude -- ${names}`,
			);
		}
		const positionals = (Array.isArray(argv._) ? argv._ : []).slice(1);
		if (positionals.length > 0) {
			throw new Error(
				`neon claude takes no positional arguments (got ${positionals.length}). ${AFTER_DASHES}, for example: neon claude -- -p "<prompt>"`,
			);
		}
		return true;
	};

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
				describe: `Neon model id Claude Code starts with (default: the model in a --settings after --, else ${DEFAULT_MODEL})`,
				type: "string",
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
			"allow-managed-settings": {
				describe:
					"Launch even when Claude Code's managed settings set a credential, base URL, model or provider, which outrank this launch's settings",
				type: "boolean",
				default: false,
			},
			// A preview that needs the account to be enabled for it.
			"smart-routing": {
				describe:
					"Run each general-purpose subagent on a model the gateway's router picks for its task",
				type: "boolean",
				default: false,
				hidden: true,
			},
			"router-name": {
				describe: "Router to ask with --smart-routing",
				type: "string",
				default: DEFAULT_ROUTER_NAME,
				hidden: true,
			},
		})
		// Text before `--` would otherwise fail as an unknown subcommand, quoting the text back.
		.strictCommands(false)
		.check(rejectClaudeArgsBeforeDashes(argv))
		.middleware(fillSingleProject as any);

export const handler = async (props: ClaudeProps) => {
	process.exit(await runClaude(props));
};
