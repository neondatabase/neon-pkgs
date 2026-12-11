import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { createLaunchDir, type LaunchDir } from "./launch.js";
import {
	ROUTING_PLUGIN_NAME,
	routedAgentNames,
	writeRoutingPlugin,
} from "./plugin.js";

const read = (path: string) => readFileSync(path, "utf8");

/** The launch's Node, as `neon claude` passes it. */
const NODE = "/opt/node/bin/node";
const readJson = (path: string): unknown => JSON.parse(read(path));

/** The YAML frontmatter of an agent or skill file, as key → raw value. */
const frontmatter = (text: string): Record<string, string> => {
	const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!match) throw new Error(`no frontmatter in: ${text}`);
	return Object.fromEntries(
		match[1]
			.split("\n")
			.filter((line) => /^[a-z-]+:/.test(line))
			.map((line) => {
				const at = line.indexOf(":");
				return [line.slice(0, at), line.slice(at + 1).trim()];
			}),
	);
};

describe("routedAgentNames", () => {
	test("maps each model to a plugin-scoped, name-safe agent", () => {
		expect(
			routedAgentNames([
				"claude-haiku-5-5",
				"gpt-6-2-astra",
				"Some.Model/v2",
			]),
		).toEqual(
			new Map([
				["claude-haiku-5-5", "neon-route-claude-haiku-5-5"],
				["gpt-6-2-astra", "neon-route-gpt-6-2-astra"],
				["Some.Model/v2", "neon-route-some-model-v2"],
			]),
		);
	});

	test("ids that slug the same stay distinct", () => {
		const names = routedAgentNames(["a.b", "a-b", "a_b"]);
		expect(new Set(names.values()).size).toBe(3);
		// The first keeps the readable name.
		expect(names.get("a.b")).toBe("neon-route-a-b");
		for (const name of names.values()) {
			expect(name).toMatch(/^neon-route-[a-z0-9]+(-[a-z0-9]+)*$/);
		}
	});
});

describe("writeRoutingPlugin", () => {
	let dir: LaunchDir | undefined;
	afterEach(async () => {
		await dir?.remove();
	});

	test("writes the plugin manifest, agents, menu, hooks and skill", async () => {
		dir = await createLaunchDir();
		const plugin = await writeRoutingPlugin(dir, {
			models: ["claude-haiku-5-5", "gpt-6-2-astra"],
			routerName: "stable",
			pricing: { "claude-haiku-5-5": { prompt: "0.0000001" } },
			node: NODE,
		});
		const root = plugin.dir;
		expect(root).toBe(join(dir.path, "plugin"));

		const manifest = readJson(join(root, ".claude-plugin/plugin.json"));
		expect(manifest).toMatchObject({
			name: "neon-smart-routing",
			version: expect.stringMatching(/^\d+\.\d+\.\d+/),
			description: expect.any(String),
		});

		expect(readdirSync(join(root, "agents")).sort()).toEqual([
			"neon-route-claude-haiku-5-5.md",
			"neon-route-gpt-6-2-astra.md",
		]);
		const agent = read(join(root, "agents/neon-route-gpt-6-2-astra.md"));
		expect(frontmatter(agent)).toEqual({
			name: '"neon-route-gpt-6-2-astra"',
			description:
				'"General-purpose agent (model chosen by Neon smart routing)"',
			model: '"gpt-6-2-astra"',
		});
		// No tools restriction, so the agent inherits every tool.
		expect(agent).not.toMatch(/^tools:/m);
		const body = agent.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
		expect(body.length).toBeGreaterThan(50);

		expect(readJson(join(root, "menu.json"))).toEqual({
			router_name: "stable",
			user_agent: expect.stringMatching(
				/^neon-cli\/\d+\.\d+\.\d+\S* \(neon-claude-route\)$/,
			),
			options: [
				{
					model: "claude-haiku-5-5",
					harness: "claude",
					agent: `${ROUTING_PLUGIN_NAME}:neon-route-claude-haiku-5-5`,
				},
				{
					model: "gpt-6-2-astra",
					harness: "claude",
					agent: `${ROUTING_PLUGIN_NAME}:neon-route-gpt-6-2-astra`,
				},
			],
		});

		expect(readJson(join(root, "hooks/hooks.json"))).toEqual({
			description: expect.any(String),
			hooks: {
				PreToolUse: [
					{
						matcher: "Agent|Task",
						hooks: [
							{
								type: "command",
								command: `${NODE} "\${CLAUDE_PLUGIN_ROOT}/hooks/route.mjs"`,
								timeout: 25,
							},
						],
					},
				],
				SessionStart: [
					{
						matcher: "startup|resume|clear|compact",
						hooks: [
							{
								type: "command",
								command: `${NODE} "\${CLAUDE_PLUGIN_ROOT}/hooks/orchestrator.mjs"`,
								timeout: 10,
							},
						],
					},
				],
			},
		});
		expect(read(join(root, "hooks/route.mjs"))).toContain("routes:select");
		expect(read(join(root, "hooks/orchestrator.mjs"))).toContain(
			"additionalContext",
		);

		const skill = read(join(root, "skills/neon-orchestrator/SKILL.md"));
		expect(frontmatter(skill)).toMatchObject({
			name: "neon-orchestrator",
		});
		// The attribution header: the source repo and file, its upstream, and the license.
		const header = /<!--([\s\S]*?)-->/.exec(skill)?.[1] ?? "";
		expect(header).toContain(
			"databricks/unity-gateway (skills/smart-router-orchestrator/SKILL.claude.md)",
		);
		expect(header).toContain("donvito/codex-astra-luna-orchestrator");
		expect(header).toContain("Apache License, Version 2.0");
		expect(header).toContain("Copyright (2026) Databricks, Inc.");
		expect(skill).not.toMatch(/omnigent/i);
		expect(skill).not.toMatch(/\bug\b|UG|Unity Gateway|ucode/);

		// Routing starts on, and the launch's prices are kept for the estimates.
		expect(readJson(join(root, "state.json"))).toEqual({ enabled: true });
		expect(readJson(join(root, "pricing.json"))).toEqual({
			models: { "claude-haiku-5-5": { prompt: "0.0000001" } },
		});
		expect(statSync(join(root, "state.json")).mode & 0o777).toBe(0o600);
		for (const script of [
			"lib.mjs",
			"smart-router.mjs",
			"statusline.mjs",
		]) {
			expect(read(join(root, "scripts", script)).length).toBeGreaterThan(
				100,
			);
		}

		// The status line runs the plugin's script, refreshed for background subagents.
		expect(plugin.statusLine).toEqual({
			type: "command",
			command: `${NODE} ${join(root, "scripts/statusline.mjs")}`,
			padding: 0,
			refreshInterval: 2,
		});

		// /smart-router: the same skill in the plugin (namespaced) and in a dir passed with
		// --add-dir (bare name, like a user skill).
		expect(plugin.addDir).toBe(join(dir.path, "skill-dir"));
		const bare = read(
			join(plugin.addDir, ".claude/skills/smart-router/SKILL.md"),
		);
		expect(read(join(root, "skills/smart-router/SKILL.md"))).toBe(bare);
		const script = join(root, "scripts/smart-router.mjs");
		expect(frontmatter(bare)).toEqual({
			name: "smart-router",
			description: expect.stringContaining("smart routing"),
			"argument-hint": "on|off|logs|usage",
			"allowed-tools": `Bash(${NODE} ${script}:*)`,
			"disable-model-invocation": "true",
		});
		// M2: the arguments reach the script through a quoted heredoc with a per-launch
		// delimiter, so the shell expands nothing in them.
		const block = /```!\n([\s\S]*?)\n```/.exec(bare)?.[1] ?? "";
		expect(block).toMatch(
			new RegExp(
				`^${NODE} ${script} <<'(NEON_SMART_ROUTER_[0-9a-f]{32})'\n\\$ARGUMENTS\n\\1$`,
			),
		);
		expect(bare).not.toContain("'$ARGUMENTS'");
		const routerHeader = /<!--([\s\S]*?)-->/.exec(bare)?.[1] ?? "";
		expect(routerHeader).toContain(
			"databricks/unity-gateway (skills/smart-router/SKILL.md)",
		);
		expect(routerHeader).toContain("Apache License, Version 2.0");
		expect(bare).not.toMatch(
			/\bug\b|UG|Unity Gateway|ucode|Databricks(?!, Inc\.)|Isaac/,
		);

		// Everything stays private to the user, like the settings file.
		expect(statSync(join(root, "hooks")).mode & 0o777).toBe(0o700);
		expect(statSync(join(root, "menu.json")).mode & 0o777).toBe(0o600);
		// M3: the --add-dir copy, which Claude Code's file tools can reach, is read-only.
		const skillDir = join(plugin.addDir, ".claude/skills/smart-router");
		expect(statSync(join(skillDir, "SKILL.md")).mode & 0o777).toBe(0o400);
		for (const path of [
			plugin.addDir,
			join(plugin.addDir, ".claude"),
			join(plugin.addDir, ".claude/skills"),
			skillDir,
		]) {
			expect(statSync(path).mode & 0o777).toBe(0o500);
		}
		await dir.remove();
		expect(existsSync(dir.path)).toBe(false);
	});

	test("quotes a Node path that needs it, and draws a new heredoc delimiter per launch", async () => {
		dir = await createLaunchDir();
		const node = "/Users/me/Node Versions/bin/node";
		const props = {
			models: ["a", "b"],
			routerName: "stable",
			pricing: {},
			node,
		};
		const plugin = await writeRoutingPlugin(dir, props);
		const hooks = readJson(join(plugin.dir, "hooks/hooks.json")) as {
			hooks: { PreToolUse: { hooks: { command: string }[] }[] };
		};
		expect(hooks.hooks.PreToolUse[0].hooks[0].command).toBe(
			`"${node}" "\${CLAUDE_PLUGIN_ROOT}/hooks/route.mjs"`,
		);
		expect(plugin.statusLine.command).toBe(
			`"${node}" ${join(plugin.dir, "scripts/statusline.mjs")}`,
		);
		const other = await createLaunchDir();
		try {
			const delimiter = (root: string) =>
				/<<'(NEON_SMART_ROUTER_[0-9a-f]+)'/.exec(
					read(join(root, "skills/smart-router/SKILL.md")),
				)?.[1];
			const again = await writeRoutingPlugin(other, props);
			expect(delimiter(plugin.dir)).toBeDefined();
			expect(delimiter(again.dir)).not.toBe(delimiter(plugin.dir));
		} finally {
			await other.remove();
		}
	});
});
