import { createHash } from "node:crypto";
import { join } from "node:path";

import pkg from "../pkg.js";
import type { LaunchDir } from "./launch.js";
import { ORCHESTRATOR_SKILL } from "./orchestrator_skill.js";
import { ORCHESTRATOR_HOOK_SOURCE, ROUTE_HOOK_SOURCE } from "./route_hook.js";

/**
 * The launch-scoped Claude Code plugin behind `neon claude --smart-routing`, loaded with
 * `--plugin-dir`. Claude Code addresses a plugin's agents as `<plugin name>:<agent name>`.
 */
export const ROUTING_PLUGIN_NAME = "neon-smart-routing";

/** Every routed agent's name starts with this; the hook uses it to skip routed spawns. */
const ROUTED_AGENT_PREFIX = "neon-route-";

const PLUGIN_SUBDIR = "plugin";

const SLUG_CHARS = 48;

const AGENT_DESCRIPTION =
	"General-purpose agent (model chosen by Neon smart routing)";

const AGENT_PROMPT =
	"You are a general-purpose agent working for a parent agent. Complete the delegated " +
	"task exactly as requested: search, read, and change code as the task needs, run the " +
	"checks it calls for, and stay within the scope, files, and constraints you were given. " +
	"Do not delegate further. Return a concise report of your findings or changes, with the " +
	"file paths and the results of the checks you ran.";

const slugify = (model: string): string =>
	model
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, SLUG_CHARS)
		.replace(/-+$/, "");

/**
 * The agent name (without the plugin prefix) for each model: `neon-route-<slug>`, safe as a
 * file name and an agent name. Ids that slug the same get a short hash to stay distinct.
 */
export const routedAgentNames = (
	models: readonly string[],
): Map<string, string> => {
	const names = new Map<string, string>();
	const taken = new Set<string>();
	for (const model of models) {
		let name = `${ROUTED_AGENT_PREFIX}${slugify(model) || "model"}`;
		if (taken.has(name)) {
			const hash = createHash("sha256").update(model).digest("hex");
			name = `${name}-${hash.slice(0, 8)}`;
		}
		taken.add(name);
		names.set(model, name);
	}
	return names;
};

const agentFile = (name: string, model: string): string =>
	[
		"---",
		`name: ${JSON.stringify(name)}`,
		`description: ${JSON.stringify(AGENT_DESCRIPTION)}`,
		`model: ${JSON.stringify(model)}`,
		"---",
		"",
		AGENT_PROMPT,
		"",
	].join("\n");

const nodeHook = (script: string, timeout: number) => ({
	type: "command",
	command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/${script}"`,
	timeout,
});

const HOOKS = {
	description: "Neon smart routing for subagents",
	hooks: {
		PreToolUse: [
			{
				matcher: "Agent|Task",
				// The script gives up on the gateway after 20 seconds, inside this limit.
				hooks: [nodeHook("route.mjs", 25)],
			},
		],
		SessionStart: [
			{
				matcher: "startup|resume|clear|compact",
				hooks: [nodeHook("orchestrator.mjs", 10)],
			},
		],
	},
};

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Writes the plugin into the launch dir, so it is removed with it, and returns the path to
 * pass to `--plugin-dir`. `models` are the options `routes:validate` found eligible.
 */
export const writeRoutingPlugin = async (
	dir: LaunchDir,
	props: { models: readonly string[]; routerName: string },
): Promise<string> => {
	const write = (name: string, content: string) =>
		dir.writePrivateFile(`${PLUGIN_SUBDIR}/${name}`, content);
	const names = routedAgentNames(props.models);

	await write(
		".claude-plugin/plugin.json",
		json({
			name: ROUTING_PLUGIN_NAME,
			version: pkg.version,
			description:
				"Launch-scoped agents and hooks that route subagents through Neon AI Gateway smart routing.",
			author: { name: "Neon" },
			license: "Apache-2.0",
		}),
	);
	for (const [model, name] of names) {
		await write(`agents/${name}.md`, agentFile(name, model));
	}
	await write(
		"menu.json",
		json({
			router_name: props.routerName,
			user_agent: `neon-cli/${pkg.version} (neon-claude-route)`,
			options: [...names].map(([model, name]) => ({
				model,
				harness: "claude",
				agent: `${ROUTING_PLUGIN_NAME}:${name}`,
			})),
		}),
	);
	await write("hooks/hooks.json", json(HOOKS));
	await write("hooks/route.mjs", ROUTE_HOOK_SOURCE);
	await write("hooks/orchestrator.mjs", ORCHESTRATOR_HOOK_SOURCE);
	await write("skills/neon-orchestrator/SKILL.md", ORCHESTRATOR_SKILL);
	return join(dir.path, PLUGIN_SUBDIR);
};
