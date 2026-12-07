import { existsSync, readdirSync } from "node:fs";
import {
	credentialInputs,
	selectCredential,
} from "@neon-internals/cli-core/auth_selection";
import type { CredentialLocation } from "@neon-internals/cli-core/credentials";
import {
	DEFAULT_PROFILE,
	locationOf,
	resolveProfile,
} from "@neon-internals/cli-core/profiles";
import { storeFor } from "../credential_io.js";
import { isCi } from "../env.js";
import { type AgentType, detectProjectAgents } from "../mcp/agents.js";
import { canPickAgentsInteractively } from "../utils/agent_picker.js";
import { detectInstalledAgents, uniqueAgentIds } from "./agents.js";
import { detectAgent } from "./detect_host.js";
import { directoryIsEmpty } from "./plan.js";

export type InitDetection = {
	authenticated: boolean;
	/** The profile whose stored session needs a new sign-in. */
	expiredSession: string | null;
	emptyDirectory: boolean;
	interactive: boolean;
	hostAgent: AgentType | null;
	detectedAgents: AgentType[];
	ci: boolean;
};

export type DetectInitEnvironmentOptions = {
	cwd: string;
	configDir: string;
	detectProjectAgents?: (
		cwd: string,
	) => readonly AgentType[] | Promise<readonly AgentType[]>;
	detectInstalledAgents?: () => Promise<readonly AgentType[]>;
	detectAgent?: () => AgentType | null;
	hasLocalCredentials?: (configDir: string) => boolean;
	expiredSessionProfile?: () => Promise<string | undefined>;
	directoryNames?: readonly string[];
	interactive?: boolean;
};

/**
 * A stored credential that cannot be read counts as signed in, so the link step reports why.
 * A profile that does not resolve (an unknown --profile) counts as signed out.
 */
const listingHasCredentials = (configDir: string, profile: string): boolean => {
	let at: CredentialLocation;
	try {
		at = locationOf(resolveProfile(configDir, profile));
	} catch {
		return false;
	}
	try {
		return storeFor(configDir).inspect(at).file !== "missing";
	} catch {
		return true;
	}
};

export const hasLocalCredentials = (configDir: string): boolean => {
	const inputs = credentialInputs();
	const selection = selectCredential({
		apiKeyFlag: inputs.apiKeyFlag,
		profileFlag: inputs.profileFlag,
		apiKeyEnv: inputs.apiKeyEnv,
		profileEnv: inputs.profileEnv,
	});
	if (
		selection.source === "explicit-api-key" ||
		selection.source === "ambient-api-key"
	) {
		return true;
	}
	const dir = configDir || inputs.configDir;
	if (!dir) {
		return false;
	}
	return listingHasCredentials(dir, selection.profile || DEFAULT_PROFILE);
};

export const collectDetectedAgents = (input: {
	host: AgentType | null;
	project: readonly AgentType[];
	global: readonly AgentType[];
}): AgentType[] =>
	uniqueAgentIds([
		...input.global,
		...input.project,
		...(input.host === null ? [] : [input.host]),
	]);

export const detectInitEnvironment = async (
	options: DetectInitEnvironmentOptions,
): Promise<InitDetection> => {
	const names =
		options.directoryNames ??
		(existsSync(options.cwd) ? readdirSync(options.cwd) : []);
	const host = (options.detectAgent ?? detectAgent)();
	const project = await (options.detectProjectAgents ?? detectProjectAgents)(
		options.cwd,
	);
	const globalAgents = await (
		options.detectInstalledAgents ?? detectInstalledAgents
	)();
	const detectedAgents = collectDetectedAgents({
		host,
		project,
		global: globalAgents,
	});
	const hasCredentials = (options.hasLocalCredentials ?? hasLocalCredentials)(
		options.configDir,
	);
	const expiredSession = hasCredentials
		? await options.expiredSessionProfile?.()
		: undefined;
	return {
		authenticated: hasCredentials && expiredSession === undefined,
		expiredSession: expiredSession ?? null,
		emptyDirectory: directoryIsEmpty(names),
		interactive: options.interactive ?? canPickAgentsInteractively(),
		hostAgent: host,
		detectedAgents,
		ci: isCi(),
	};
};
