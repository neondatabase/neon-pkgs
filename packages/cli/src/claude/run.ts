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
	type LaunchDir,
	SignalRelay,
	spawnClaude,
} from "./launch.js";
import { writeRoutingPlugin } from "./plugin.js";
import { DEFAULT_ROUTER_NAME, prepareSmartRouting } from "./routing.js";
import {
	buildGatewaySettings,
	type ClaudeSettings,
	DEFAULT_MODEL,
	GATEWAY_TOKEN_ENV,
	hasCustomStatusLine,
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
	smartRouting?: boolean;
	routerName?: string;
	"--"?: string[];
};

/** Tells the plugin's routing hook where the gateway is. Not a secret, unlike the token. */
export const GATEWAY_BASE_ENV = "NEON_CLAUDE_GATEWAY_BASE";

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
		let dir: LaunchDir | undefined;
		try {
			// Inside the try, so a failed mkdtemp still revokes the credential.
			dir = await createLaunchDir();
			const routing = props.smartRouting
				? await smartRoutingArgs({
						dir,
						baseUrl,
						token: credential.token,
						routerName: props.routerName ?? DEFAULT_ROUTER_NAME,
						userSettings,
					})
				: undefined;
			const settingsFile = await dir.writePrivateFile(
				"settings.json",
				JSON.stringify(
					routing?.statusLine
						? { ...settings, statusLine: routing.statusLine }
						: settings,
					null,
					2,
				),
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
				[
					"--settings",
					settingsFile,
					...(routing?.args ?? []),
					...passthrough,
				],
				{
					...process.env,
					...routing?.env,
					[GATEWAY_TOKEN_ENV]: credential.token,
				},
				{ relay },
			);
			await flushed;
			return code;
		} finally {
			await dir?.remove();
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

/**
 * The extra argv, env and status line that turn on smart routing, or none when the gateway
 * can't route for this launch; then Claude Code starts exactly as it would without the flag.
 */
const smartRoutingArgs = async (props: {
	dir: LaunchDir;
	baseUrl: string;
	token: string;
	routerName: string;
	userSettings: ClaudeSettings;
}): Promise<
	| {
			args: string[];
			env: Record<string, string>;
			statusLine?: Record<string, unknown>;
	  }
	| undefined
> => {
	const plan = await prepareSmartRouting(props);
	if ("unavailable" in plan) {
		log.warning(
			`smart routing unavailable: ${plan.unavailable}; launching without it`,
		);
		return undefined;
	}
	const plugin = await writeRoutingPlugin(props.dir, {
		models: plan.models,
		routerName: props.routerName,
		pricing: plan.pricing,
	});
	log.info(
		`Smart routing is on: subagents are routed between ${plan.models.length} models (router ${props.routerName}). Use /smart-router on|off|logs|usage.`,
	);
	// Our --settings would override the user's own status line, so theirs wins.
	const customStatusLine = await hasCustomStatusLine(props.userSettings);
	if (customStatusLine) {
		log.warning(
			"a custom statusLine is set, so the Neon smart routing status line is off; /smart-router still works",
		);
	}
	return {
		args: ["--plugin-dir", plugin.dir, "--add-dir", plugin.addDir],
		env: { [GATEWAY_BASE_ENV]: props.baseUrl },
		...(customStatusLine ? {} : { statusLine: plugin.statusLine }),
	};
};
