import { readFile } from "node:fs/promises";
import { join } from "node:path";
import which from "which";

import { closeAnalytics } from "../analytics.js";
import { defaultDir } from "../config.js";
import { log } from "../log.js";
import type { BranchScopeProps } from "../types.js";
import { resolveBranchRef } from "../utils/enrichers.js";
import { resolveClaudeBin } from "./binary.js";
import {
	checkAccountModels,
	DEFAULT_TOKEN_TTL,
	mintGatewayCredential,
	parseTokenTtl,
	resolveGatewayBaseUrl,
	revokeGatewayCredential,
} from "./gateway.js";
import {
	GUARD_SCRIPT,
	GUARD_SESSION_FILE,
	GUARD_SUBDIR,
	guardHookSource,
} from "./guard_hook.js";
import {
	createLaunchDir,
	exitCodeFor,
	type LaunchDir,
	SignalRelay,
	spawnClaude,
} from "./launch.js";
import { checkManagedSettings } from "./managed.js";
import { writeRoutingPlugin } from "./plugin.js";
import { shellPath } from "./router_scripts.js";
import { DEFAULT_ROUTER_NAME, prepareSmartRouting } from "./routing.js";
import {
	addSessionStartHook,
	buildGatewaySettings,
	type ClaudeSettings,
	GATEWAY_TOKEN_ENV,
	hasCustomStatusLine,
	mergeSettings,
	PINNED_MODELS,
	readUserSettings,
	resolveLaunchModel,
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
	allowManagedSettings?: boolean;
	configDir?: string;
	"--"?: string[];
};

/** Tells the plugin's routing hook where the gateway is. Not a secret, unlike the token. */
export const GATEWAY_BASE_ENV = "NEON_CLAUDE_GATEWAY_BASE";

/** Where the routing hook appends its decisions; the launcher sets its default. */
export const ROUTING_LOG_ENV = "NEON_CLAUDE_ROUTING_LOG";

/**
 * The Node that runs the launch's hooks, status line and `/smart-router`, by absolute path so
 * they don't depend on PATH: this process's own, except in the standalone binary (where
 * `process.execPath` is the binary), which looks for `node` on PATH.
 */
export const resolveNodeBin = async ({
	isPackaged = () => (process as { pkg?: unknown }).pkg !== undefined,
	execPath = process.execPath,
	which: find = (command: string) => which(command, { nothrow: true }),
}: {
	isPackaged?: () => boolean;
	execPath?: string;
	which?: (command: string) => Promise<string | null>;
} = {}): Promise<string | undefined> =>
	isPackaged() ? ((await find("node")) ?? undefined) : execPath;

const isPrintMode = (args: readonly string[]) =>
	args.some(
		(arg) =>
			arg === "-p" || arg === "--print" || arg.startsWith("--print="),
	);

/**
 * Launches Claude Code against the branch's AI Gateway and resolves with the exit code to
 * exit with. Everything that can fail on bad input runs before the credential is minted;
 * once it is, the credential is revoked and the launch dir removed however the run ends.
 */
export const runClaude = async (props: ClaudeProps): Promise<number> => {
	if (process.platform === "win32") {
		throw new Error(
			"neon claude is not supported on Windows yet. Run it from WSL, or on macOS or Linux.",
		);
	}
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
	await checkManagedSettings({ allow: props.allowManagedSettings === true });

	const branch = await resolveBranchRef(props);
	const baseUrl = await resolveGatewayBaseUrl({
		apiClient: props.apiClient,
		projectId: props.projectId,
		branchId: branch.branchId,
		gatewayUrl: props.gatewayUrl,
	});
	const model = resolveLaunchModel(props.model, userSettings);
	const node = await resolveNodeBin();
	if (!node) {
		log.warning(
			"Node.js is not on PATH, so the check that Claude Code really uses the gateway is off for this launch",
		);
	}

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
			if (relay.received) {
				return exitCodeFor(null, relay.received);
			}
			await checkAccountModels({
				baseUrl,
				token: credential.token,
				models: [model, ...Object.values(PINNED_MODELS)],
				projectId: props.projectId,
				branchId: branch.branchId,
				signal: relay.signal,
			});
			// Inside the try, so a failed mkdtemp still revokes the credential.
			dir = await createLaunchDir();
			let settings = mergeSettings(
				userSettings,
				buildGatewaySettings({ baseUrl, model }),
			);
			if (node) {
				const guard = await dir.writePrivateFile(
					`${GUARD_SUBDIR}/${GUARD_SCRIPT}`,
					guardHookSource(`${baseUrl}/anthropic`),
				);
				settings = addSessionStartHook(settings, {
					matcher: "startup|resume|clear|compact",
					hooks: [
						{
							type: "command",
							command: `${shellPath(node)} ${shellPath(guard)}`,
							timeout: 10,
						},
					],
				});
			}
			const routing = props.smartRouting
				? await smartRoutingArgs({
						dir,
						baseUrl,
						token: credential.token,
						routerName: props.routerName ?? DEFAULT_ROUTER_NAME,
						userSettings,
						node,
						routingLog:
							process.env[ROUTING_LOG_ENV] ||
							join(
								props.configDir ?? defaultDir,
								"claude-routing.jsonl",
							),
						signal: relay.signal,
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
			if (!isPrintMode(passthrough)) {
				await printResumeHint(dir, props, branch.branchId);
			}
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
 * Claude Code's own exit hint (`claude --resume <id>`) would start the session without the
 * gateway, and with a settings path that no longer exists; this prints the neon spelling. The
 * session id comes from the SessionStart guard, so there is none without Node.
 */
const printResumeHint = async (
	dir: LaunchDir,
	props: ClaudeProps,
	branchId: string,
): Promise<void> => {
	let sessionId: unknown;
	try {
		({ session_id: sessionId } = JSON.parse(
			await readFile(
				join(dir.path, GUARD_SUBDIR, GUARD_SESSION_FILE),
				"utf8",
			),
		) as { session_id?: unknown });
	} catch {
		return;
	}
	if (typeof sessionId !== "string" || !/^[\w-]+$/.test(sessionId)) return;
	const flags = [
		"--project-id",
		props.projectId,
		"--branch",
		branchId,
		...(props.model ? ["--model", props.model] : []),
		...(props.gatewayUrl ? ["--gateway-url", props.gatewayUrl] : []),
		...(props.smartRouting ? ["--smart-routing"] : []),
		...(props.smartRouting &&
		props.routerName &&
		props.routerName !== DEFAULT_ROUTER_NAME
			? ["--router-name", props.routerName]
			: []),
	];
	log.info(
		`To resume this session on the Neon AI Gateway: neon claude ${flags.map(shellPath).join(" ")} -- --resume ${sessionId} (or -- --continue). Claude Code's own hint above starts it without the gateway.`,
	);
};

const errorCode = (err: unknown): string =>
	err instanceof Error && "code" in err && typeof err.code === "string"
		? err.code
		: err instanceof Error
			? err.message
			: String(err);

/**
 * The extra argv, env and status line that turn on smart routing, or none when the gateway
 * can't route for this launch, Node is missing, or the plugin can't be written; then Claude
 * Code starts exactly as it would without the flag.
 */
export const smartRoutingArgs = async (
	props: {
		dir: LaunchDir;
		baseUrl: string;
		token: string;
		routerName: string;
		userSettings: ClaudeSettings;
		node: string | undefined;
		routingLog: string;
		signal?: AbortSignal;
	},
	{
		prepare = prepareSmartRouting,
		writePlugin = writeRoutingPlugin,
	}: {
		prepare?: typeof prepareSmartRouting;
		writePlugin?: typeof writeRoutingPlugin;
	} = {},
): Promise<
	| {
			args: string[];
			env: Record<string, string>;
			statusLine?: Record<string, unknown>;
	  }
	| undefined
> => {
	const { node } = props;
	if (!node) {
		log.warning("smart routing needs Node.js; launching without it");
		return undefined;
	}
	const plan = await prepare(props);
	if ("unavailable" in plan) {
		log.warning(
			`smart routing unavailable: ${plan.unavailable}; launching without it`,
		);
		return undefined;
	}
	let plugin: Awaited<ReturnType<typeof writeRoutingPlugin>>;
	try {
		plugin = await writePlugin(props.dir, {
			models: plan.models,
			routerName: props.routerName,
			pricing: plan.pricing,
			node,
		});
	} catch (err) {
		log.warning(
			`smart routing unavailable: could not write its plugin (${errorCode(err)}); launching without it`,
		);
		return undefined;
	}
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
		env: {
			[GATEWAY_BASE_ENV]: props.baseUrl,
			[ROUTING_LOG_ENV]: props.routingLog,
		},
		...(customStatusLine ? {} : { statusLine: plugin.statusLine }),
	};
};
