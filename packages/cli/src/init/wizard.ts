import chalk from "chalk";
import prompts from "prompts";

import { BUCKET_NAME, CONFIG_INIT_SERVICES } from "../config_template.js";
import type { AgentType } from "../mcp/agents.js";
import { getAgentDisplayName, listMcpAgentIds } from "../mcp/agents.js";
import type { NeonService } from "../neon_services.js";
import type { UnusablePluginsCommand } from "../plugins/targets.js";
import { listSkillIds, NEON_SKILL_CATALOG } from "../skills/catalog.js";
import {
	canPickAgentsInteractively,
	pickAgentsInteractively,
} from "../utils/agent_picker.js";
import type { PackageManager } from "../utils/package_manager.js";
import { installedPackageManagers } from "../utils/package_manager.js";
import {
	keepPostgresSelected,
	POSTGRES_SERVICE_CHOICE,
} from "../utils/service_picker.js";
import { InitCancelled, restoreCursorVisibilityOnAbort } from "./cancelled.js";
import {
	AGENT_DETECTED_DESCRIPTION,
	AGENT_MCP_PICKER_MESSAGE,
	AGENT_MCP_SKIP_MESSAGE,
	AGENT_OTHER_DESCRIPTION,
	AGENT_PICKER_MESSAGE,
	AGENT_PLUGIN_SKIP_MESSAGE,
	AGENT_SETUP_MESSAGE,
	AGENT_SETUP_PLUGIN_DESCRIPTION,
	AGENT_SETUP_PLUGIN_TITLE,
	AGENT_SETUP_SKILLS_DESCRIPTION,
	AGENT_SETUP_SKILLS_TITLE,
	AGENT_SETUP_SKIP_DESCRIPTION,
	AGENT_SETUP_SKIP_TITLE,
	AGENT_SKILLS_PICKER_MESSAGE,
	AGENT_SKILLS_SKIP_MESSAGE,
	APP_CREATE_DESCRIPTION,
	APP_CREATE_TITLE,
	APP_MESSAGE,
	APP_SKIP_DESCRIPTION,
	APP_SKIP_TITLE,
	agentUnusableCommandDescription,
	CONFIG_CONFIRM_HINT,
	CONFIG_CONFIRM_MESSAGE,
	MCP_AUTH_API_KEY_DESCRIPTION,
	MCP_AUTH_API_KEY_TITLE,
	MCP_AUTH_MESSAGE,
	MCP_AUTH_OAUTH_DESCRIPTION,
	MCP_AUTH_OAUTH_TITLE,
	MCP_SCOPE_GLOBAL_DESCRIPTION,
	MCP_SCOPE_GLOBAL_TITLE,
	MCP_SCOPE_MESSAGE,
	MCP_SCOPE_PROJECT_DESCRIPTION,
	MCP_SCOPE_PROJECT_TITLE,
	MODE_CUSTOM_DESCRIPTION,
	MODE_CUSTOM_TITLE,
	MODE_MESSAGE,
	MODE_RECOMMENDED_DESCRIPTION,
	MODE_RECOMMENDED_TITLE,
	PACKAGE_MANAGER_MESSAGE,
	PROJECT_SETUP_CLAIMABLE_DESCRIPTION,
	PROJECT_SETUP_CLAIMABLE_TITLE,
	PROJECT_SETUP_LINK_DESCRIPTION,
	PROJECT_SETUP_LINK_TITLE,
	PROJECT_SETUP_MESSAGE,
	SERVICES_HINT,
	SERVICES_MESSAGE,
	SKILLS_PICKER_MESSAGE,
} from "./copy.js";
import type {
	InitAgentSetupChoice,
	InitMcpAuthChoice,
	InitMcpConfigLocation,
	InitMode,
	InitProjectSetupChoice,
} from "./mode.js";
import { INIT_NEEDS_YES_OR_TERMINAL } from "./plan.js";

const restoreCursorOnAbort = (state: { aborted: boolean }) => {
	restoreCursorVisibilityOnAbort(state);
};

const requireInteractive = (): void => {
	if (!canPickAgentsInteractively()) {
		throw new Error(INIT_NEEDS_YES_OR_TERMINAL);
	}
};

const aborted = (): never => {
	throw new InitCancelled();
};

export const pickCreateAppInteractively = async (): Promise<boolean> => {
	requireInteractive();
	const { app } = await prompts({
		onState: restoreCursorOnAbort,
		type: "select",
		name: "app",
		message: APP_MESSAGE,
		initial: 0,
		choices: [
			{
				title: APP_CREATE_TITLE,
				value: true,
				description: APP_CREATE_DESCRIPTION,
			},
			{
				title: APP_SKIP_TITLE,
				value: false,
				description: APP_SKIP_DESCRIPTION,
			},
		],
	});
	if (typeof app !== "boolean") {
		return aborted();
	}
	return app;
};

export const pickInitModeInteractively = async (): Promise<InitMode> => {
	requireInteractive();
	const { mode } = await prompts({
		onState: restoreCursorOnAbort,
		type: "select",
		name: "mode",
		message: MODE_MESSAGE,
		initial: 0,
		choices: [
			{
				title: MODE_RECOMMENDED_TITLE,
				value: "recommended",
				description: MODE_RECOMMENDED_DESCRIPTION,
			},
			{
				title: MODE_CUSTOM_TITLE,
				value: "custom",
				description: MODE_CUSTOM_DESCRIPTION,
			},
		],
	});
	if (mode !== "recommended" && mode !== "custom") {
		return aborted();
	}
	return mode;
};

export const pickAgentSetupInteractively =
	async (): Promise<InitAgentSetupChoice> => {
		requireInteractive();
		const { setup } = await prompts({
			onState: restoreCursorOnAbort,
			type: "select",
			name: "setup",
			message: AGENT_SETUP_MESSAGE,
			initial: 0,
			choices: [
				{
					title: AGENT_SETUP_PLUGIN_TITLE,
					value: "plugin",
					description: AGENT_SETUP_PLUGIN_DESCRIPTION,
				},
				{
					title: AGENT_SETUP_SKILLS_TITLE,
					value: "skills-mcp",
					description: AGENT_SETUP_SKILLS_DESCRIPTION,
				},
				{
					title: AGENT_SETUP_SKIP_TITLE,
					value: "skip",
					description: AGENT_SETUP_SKIP_DESCRIPTION,
				},
			],
		});
		if (setup !== "plugin" && setup !== "skills-mcp" && setup !== "skip") {
			return aborted();
		}
		return setup;
	};

export const pickInitAgentsInteractively = async (input: {
	available: readonly AgentType[];
	detected: readonly AgentType[];
	/** Checked by default. Defaults to `detected`. */
	preselected?: readonly AgentType[];
	unusableCommands?: readonly UnusablePluginsCommand[];
	setup: "plugin" | "skills" | "mcp";
}): Promise<AgentType[] | undefined> => {
	requireInteractive();
	const detected = new Set(input.detected);
	const unusable = new Map(
		(input.unusableCommands ?? []).map((row) => [row.agent, row]),
	);
	const selected = await pickAgentsInteractively({
		onCancel: aborted,
		message:
			input.setup === "skills"
				? AGENT_SKILLS_PICKER_MESSAGE
				: input.setup === "mcp"
					? AGENT_MCP_PICKER_MESSAGE
					: AGENT_PICKER_MESSAGE,
		skipMessage:
			input.setup === "plugin"
				? AGENT_PLUGIN_SKIP_MESSAGE
				: input.setup === "skills"
					? AGENT_SKILLS_SKIP_MESSAGE
					: AGENT_MCP_SKIP_MESSAGE,
		selected: input.preselected ?? input.detected,
		choices: input.available.map((id) => {
			const row = unusable.get(id);
			return {
				id,
				title: `${getAgentDisplayName(id)} (${id})`,
				description:
					row !== undefined
						? agentUnusableCommandDescription(row)
						: detected.has(id)
							? AGENT_DETECTED_DESCRIPTION
							: AGENT_OTHER_DESCRIPTION,
			};
		}),
	});
	return selected.length > 0 ? selected : undefined;
};

export const pickInitSkillsInteractively = async (): Promise<string[]> => {
	requireInteractive();
	const { skills } = await prompts({
		onState: restoreCursorOnAbort,
		type: "multiselect",
		name: "skills",
		message: SKILLS_PICKER_MESSAGE,
		instructions: false,
		min: 1,
		choices: NEON_SKILL_CATALOG.map((entry) => ({
			value: entry.skill,
			title: entry.skill,
			selected: entry.defaultSelected,
		})),
	});
	if (!Array.isArray(skills)) {
		return aborted();
	}
	const allowed = new Set(listSkillIds());
	return skills.filter(
		(skill): skill is string =>
			typeof skill === "string" && allowed.has(skill),
	);
};

export const pickInitMcpConfigLocationInteractively =
	async (): Promise<InitMcpConfigLocation> => {
		requireInteractive();
		const { scope } = await prompts({
			onState: restoreCursorOnAbort,
			type: "select",
			name: "scope",
			message: MCP_SCOPE_MESSAGE,
			initial: 0,
			choices: [
				{
					title: MCP_SCOPE_GLOBAL_TITLE,
					value: "global",
					description: MCP_SCOPE_GLOBAL_DESCRIPTION,
				},
				{
					title: MCP_SCOPE_PROJECT_TITLE,
					value: "project",
					description: MCP_SCOPE_PROJECT_DESCRIPTION,
				},
			],
		});
		if (scope !== "global" && scope !== "project") {
			return aborted();
		}
		return scope;
	};

export const pickInitMcpAuthInteractively = async (input: {
	authenticated: boolean;
}): Promise<InitMcpAuthChoice> => {
	requireInteractive();
	const { auth } = await prompts({
		onState: restoreCursorOnAbort,
		type: "select",
		name: "auth",
		message: MCP_AUTH_MESSAGE,
		initial: input.authenticated ? 1 : 0,
		choices: [
			{
				title: MCP_AUTH_OAUTH_TITLE,
				value: "oauth",
				description: MCP_AUTH_OAUTH_DESCRIPTION,
			},
			{
				title: MCP_AUTH_API_KEY_TITLE,
				value: "api-key",
				description: MCP_AUTH_API_KEY_DESCRIPTION,
			},
		],
	});
	if (auth !== "oauth" && auth !== "api-key") {
		return aborted();
	}
	return auth;
};

export const pickInitProjectSetupInteractively =
	async (): Promise<InitProjectSetupChoice> => {
		requireInteractive();
		const { setup } = await prompts({
			onState: restoreCursorOnAbort,
			type: "select",
			name: "setup",
			message: PROJECT_SETUP_MESSAGE,
			initial: 0,
			choices: [
				{
					title: PROJECT_SETUP_LINK_TITLE,
					value: "link",
					description: PROJECT_SETUP_LINK_DESCRIPTION,
				},
				{
					title: PROJECT_SETUP_CLAIMABLE_TITLE,
					value: "claimable",
					description: PROJECT_SETUP_CLAIMABLE_DESCRIPTION,
				},
			],
		});
		if (setup !== "link" && setup !== "claimable") {
			return aborted();
		}
		return setup;
	};

export const pickInitConfigInteractively = async (): Promise<boolean> => {
	requireInteractive();
	process.stdout.write(`${chalk.dim(CONFIG_CONFIRM_HINT)}\n`);
	const { value } = await prompts({
		onState: restoreCursorOnAbort,
		type: "confirm",
		name: "value",
		message: CONFIG_CONFIRM_MESSAGE,
		initial: true,
	});
	if (value === undefined) {
		return aborted();
	}
	return value === true;
};

export const pickInitServicesInteractively = async (): Promise<
	NeonService[]
> => {
	requireInteractive();
	process.stdout.write(`${chalk.dim(SERVICES_HINT)}\n`);
	const question = {
		onState: restoreCursorOnAbort,
		onRender() {
			keepPostgresSelected(this);
		},
		type: "multiselect" as const,
		name: "services" as const,
		message: SERVICES_MESSAGE,
		instructions: false,
		cursor: 1,
		choices: [
			POSTGRES_SERVICE_CHOICE,
			{
				value: "auth",
				title: "Managed Better Auth",
				description:
					"Declare managed authentication for users and sessions.",
			},
			{
				value: "data-api",
				title: "Data API",
				description:
					"Declare an HTTP API for Postgres. Also declares Managed Better Auth, unless the branch's Data API already uses an external identity provider.",
			},
			{
				value: "functions",
				title: "Functions",
				description:
					"Declare a hello function and add its source file.",
			},
			{
				value: "object-storage",
				title: "Object Storage",
				description: `Declare a private S3-compatible bucket named ${BUCKET_NAME}.`,
			},
			{
				value: "ai-gateway",
				title: "AI Gateway",
				description:
					"Declare AI Gateway access. Requires an eligible Neon plan.",
			},
		],
	};
	const { services } = await prompts(question);
	if (!Array.isArray(services)) {
		return aborted();
	}
	return CONFIG_INIT_SERVICES.filter((service) => services.includes(service));
};

export const pickInitPackageManagerInteractively = async (): Promise<
	PackageManager | undefined
> => {
	requireInteractive();
	const available = installedPackageManagers();
	if (available.length <= 1) {
		return available[0];
	}
	const initial = Math.max(0, available.indexOf("npm"));
	const { pm } = await prompts({
		onState: restoreCursorOnAbort,
		type: "select",
		name: "pm",
		message: PACKAGE_MANAGER_MESSAGE,
		initial,
		choices: available.map((id) => ({
			title: id,
			value: id,
		})),
	});
	if (pm !== "npm" && pm !== "pnpm" && pm !== "yarn" && pm !== "bun") {
		return aborted();
	}
	return pm;
};

export const pickInitLinkInteractively = async (): Promise<boolean> => {
	requireInteractive();
	const { value } = await prompts({
		onState: restoreCursorOnAbort,
		type: "confirm",
		name: "value",
		message: "Link this project to a Neon project now?",
		initial: true,
	});
	if (value === undefined) {
		return aborted();
	}
	return value === true;
};

export const initAgentIds = (): AgentType[] => listMcpAgentIds();
