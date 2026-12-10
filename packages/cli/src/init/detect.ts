import { existsSync, readdirSync } from "node:fs";
import {
	credentialInputs,
	selectCredential,
} from "@neon-internals/cli-core/auth_selection";
import type { CredentialLocation } from "@neon-internals/cli-core/credentials";
import {
	DEFAULT_PROFILE,
	inspectProfiles,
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
	/** A stored credential exists but cannot be read; `authenticated` is true so link reports it. */
	credentialUnreadable: boolean;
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

export type LocalCredential = "none" | "readable" | "unreadable";

/**
 * An unusable profiles.json or a stored credential that cannot be read is "unreadable", so the
 * link step reports why. An unknown --profile in a readable profiles.json is "none".
 */
const storedCredential = (
	configDir: string,
	profile: string,
): LocalCredential => {
	if (inspectProfiles(configDir).kind === "unusable") {
		return "unreadable";
	}
	let at: CredentialLocation;
	try {
		at = locationOf(resolveProfile(configDir, profile));
	} catch {
		return "none";
	}
	try {
		const { file } = storeFor(configDir).inspect(at);
		return file === "missing"
			? "none"
			: file === "ok"
				? "readable"
				: "unreadable";
	} catch {
		return "unreadable";
	}
};

export const localCredential = (configDir: string): LocalCredential => {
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
		return "readable";
	}
	const dir = configDir || inputs.configDir;
	if (!dir) {
		return "none";
	}
	return storedCredential(dir, selection.profile || DEFAULT_PROFILE);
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
	const credential: LocalCredential = options.hasLocalCredentials
		? options.hasLocalCredentials(options.configDir)
			? "readable"
			: "none"
		: localCredential(options.configDir);
	const expiredSession =
		credential === "readable"
			? await options.expiredSessionProfile?.()
			: undefined;
	return {
		authenticated: credential !== "none" && expiredSession === undefined,
		credentialUnreadable: credential === "unreadable",
		expiredSession: expiredSession ?? null,
		emptyDirectory: directoryIsEmpty(names),
		interactive: options.interactive ?? canPickAgentsInteractively(),
		hostAgent: host,
		detectedAgents,
		ci: isCi(),
	};
};
