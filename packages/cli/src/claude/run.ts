import { closeAnalytics } from "../analytics.js";
import { log } from "../log.js";
import type { BranchScopeProps } from "../types.js";
import { resolveBranchRef } from "../utils/enrichers.js";
import { resolveClaudeBin } from "./binary.js";
import {
	DEFAULT_TOKEN_TTL,
	mintGatewayCredential,
	parseTokenTtl,
	resolveGatewayBaseUrl,
	revokeGatewayCredential,
} from "./gateway.js";
import {
	createLaunchDir,
	exitCodeFor,
	SignalRelay,
	spawnClaude,
} from "./launch.js";
import {
	buildGatewaySettings,
	DEFAULT_MODEL,
	GATEWAY_TOKEN_ENV,
	mergeSettings,
	readUserSettings,
	splitSettingsArg,
} from "./settings.js";

/** Cap on the analytics flush, counted from when Claude Code launches. */
const ANALYTICS_FLUSH_TIMEOUT_MS = 3000;

export type ClaudeProps = BranchScopeProps & {
	branch?: string;
	model?: string;
	tokenTtl?: string;
	gatewayUrl?: string;
	claudeBin?: string;
	"--"?: string[];
};

/**
 * Launches Claude Code against the branch's AI Gateway and resolves with the exit code to
 * exit with. Everything that can fail on bad input runs before the credential is minted;
 * once it is, the credential is revoked and the launch dir removed however the run ends.
 */
export const runClaude = async (props: ClaudeProps): Promise<number> => {
	const claudeBin = await resolveClaudeBin(props.claudeBin);
	const ttl = parseTokenTtl(props.tokenTtl ?? DEFAULT_TOKEN_TTL);
	if (ttl.clamped) {
		log.warning(
			`--token-ttl ${props.tokenTtl} is outside what the API accepts (1 minute to 365 days, with a margin for request latency); using ${ttl.clamped}.`,
		);
	}
	const { settings: userSettingsArg, rest: passthrough } = splitSettingsArg(
		props["--"] ?? [],
	);
	const userSettings =
		userSettingsArg === undefined
			? {}
			: await readUserSettings(userSettingsArg);

	const branch = await resolveBranchRef(props);
	const baseUrl = await resolveGatewayBaseUrl({
		apiClient: props.apiClient,
		projectId: props.projectId,
		branchId: branch.branchId,
		gatewayUrl: props.gatewayUrl,
	});
	const settings = mergeSettings(
		userSettings,
		buildGatewaySettings({ baseUrl, model: props.model ?? DEFAULT_MODEL }),
	);

	const relay = new SignalRelay().start();
	try {
		const credential = await mintGatewayCredential({
			apiClient: props.apiClient,
			projectId: props.projectId,
			branchId: branch.branchId,
			branchName: branch.branchName,
			ttlMs: ttl.ms,
		});
		const dir = await createLaunchDir();
		try {
			const settingsFile = await dir.writePrivateFile(
				"settings.json",
				JSON.stringify(settings, null, 2),
			);
			if (relay.received) {
				return exitCodeFor(null, relay.received);
			}
			log.info(
				`Launching Claude Code on the AI Gateway of branch ${branch.branchName} (${baseUrl}). Its credential expires at ${credential.expiresAt} and is revoked when Claude Code exits.`,
			);
			// The flush runs while Claude Code does, and is awaited before the process exits.
			const flushed = closeAnalytics({
				timeout: ANALYTICS_FLUSH_TIMEOUT_MS,
			});
			const code = await spawnClaude(
				claudeBin,
				["--settings", settingsFile, ...passthrough],
				{ ...process.env, [GATEWAY_TOKEN_ENV]: credential.token },
				{ relay },
			);
			await flushed;
			return code;
		} finally {
			await dir.remove();
			await revokeGatewayCredential({
				apiClient: props.apiClient,
				projectId: props.projectId,
				branchId: branch.branchId,
				credential,
			});
		}
	} finally {
		relay.stop();
	}
};
