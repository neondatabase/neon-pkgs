import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	type AgentType,
	detectInstalledAgents,
	detectProjectAgents,
	getSkillsAgentName,
	listMcpAgentIds,
	supportsSkills,
	uniqueAgentIds,
} from "../init/agents.js";

export type SkillsInstallScope = "global" | "project";

export const skillsInstallableAgents = (): AgentType[] =>
	listMcpAgentIds().filter((id) => supportsSkills(id));

export const detectSkillsAgents = async (options: {
	scope: SkillsInstallScope;
	cwd: string;
	detectInstalledAgents?: () => Promise<readonly AgentType[]>;
}): Promise<AgentType[]> => {
	const detected =
		options.scope === "project"
			? detectProjectAgents(options.cwd)
			: await (options.detectInstalledAgents ?? detectInstalledAgents)();
	return uniqueAgentIds(detected).filter((id) => supportsSkills(id));
};

export const mappedSkillsAgentNames = (
	agents: readonly AgentType[],
): string[] => {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const agent of agents) {
		const name = getSkillsAgentName(agent);
		if (name === undefined || seen.has(name)) {
			continue;
		}
		seen.add(name);
		names.push(name);
	}
	if (names.length === 0) {
		throw new Error(
			`None of the selected agents can install skills. Supported agents: ${skillsInstallableAgents().join(", ")}`,
		);
	}
	return names;
};

type SkillsCliTarget = {
	skills: string[];
	agents: string[];
};

/**
 * Splits one `skills add` into the skills that already have a shared copy in
 * `.agents/skills` and the rest. The skills CLI copies straight into the agent's
 * folder when every target shares one folder, which replaces an agent's symlink
 * to the shared copy and leaves that copy stale. Its `universal` target is that
 * shared folder, so adding it keeps symlink mode for those skills only.
 */
export const skillsCliTargets = (options: {
	skills: readonly string[];
	agents: readonly string[];
	global: boolean;
	cwd: string;
}): SkillsCliTarget[] => {
	const sharedDir = join(
		options.global ? homedir() : options.cwd,
		".agents",
		"skills",
	);
	const inShared = options.skills.filter((skill) =>
		existsSync(join(sharedDir, skill, "SKILL.md")),
	);
	const rest = options.skills.filter((skill) => !inShared.includes(skill));
	const targets: SkillsCliTarget[] = [];
	if (rest.length > 0) {
		targets.push({ skills: rest, agents: [...options.agents] });
	}
	if (inShared.length > 0) {
		targets.push({
			skills: inShared,
			agents: [...options.agents, "universal"],
		});
	}
	return targets;
};
