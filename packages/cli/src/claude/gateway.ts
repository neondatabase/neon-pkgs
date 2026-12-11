import { isNeonApiError, type NeonApiClient, retryOnLock } from "../api.js";
import { log } from "../log.js";
import {
	aiGatewayModelsUrl,
	buildAiGatewayNotice,
	fetchGatewayCatalog,
} from "../utils/ai_gateway_notice.js";

const MINUTE_MS = 60_000;
const UNIT_MS = { m: MINUTE_MS, h: 60 * MINUTE_MS, d: 24 * 60 * MINUTE_MS };
/**
 * The credentials API accepts an `expires_at` from 1 minute to 365 days after it receives the
 * request. Exactly 1 minute from our clock is already less by then (the local API rejects it),
 * so the floor has a margin.
 */
const MIN_TTL_MS = 2 * MINUTE_MS;
const MAX_TTL_MS = 365 * UNIT_MS.d;

export const DEFAULT_TOKEN_TTL = "12h";

export type TokenTtl = { ms: number; clamped?: "2m" | "365d" };

/** `30m`, `12h`, `7d`, clamped to what the API accepts. */
export const parseTokenTtl = (text: string): TokenTtl => {
	const match = /^(\d+)([mhd])$/i.exec(text.trim());
	if (!match) {
		throw new Error(
			`--token-ttl must be a number followed by m, h, or d (for example 30m, 12h, 7d); got ${text}`,
		);
	}
	const unit = match[2].toLowerCase() as keyof typeof UNIT_MS;
	const ms = Number(match[1]) * UNIT_MS[unit];
	if (ms < MIN_TTL_MS) return { ms: MIN_TTL_MS, clamped: "2m" };
	if (ms > MAX_TTL_MS) return { ms: MAX_TTL_MS, clamped: "365d" };
	return { ms };
};

const utcStamp = (date: Date): string =>
	date
		.toISOString()
		.replace(/\.\d{3}Z$/, "")
		.replace(/[-:T]/g, "");

/** Tells the user's launches apart in `neon credentials list`. */
export const credentialName = (branchName: string, now: Date): string =>
	`neon-claude ${branchName} ${utcStamp(now)}`;

export const GATEWAY_URL_ENV = "NEON_AI_GATEWAY_BASE_URL";

const normalizeBaseUrl = (value: string, source: string): string => {
	try {
		new URL(value);
	} catch {
		throw new Error(`${source} is not a URL: ${value}`);
	}
	return value.replace(/\/+$/, "");
};

const gatewayUnavailable = (branchId: string) =>
	new Error(
		`AI Gateway isn't enabled for this organization or branch (${branchId}). ` +
			"See https://neon.com/docs/ai-gateway, or pass --gateway-url <url>.",
	);

const notFoundReason = (err: unknown): string | undefined => {
	if (!isNeonApiError(err) || err.status !== 404) return undefined;
	const data = err.data;
	return data &&
		typeof data === "object" &&
		"reason" in data &&
		typeof data.reason === "string"
		? data.reason
		: undefined;
};

/**
 * The branch gateway's root URL, with no trailing `/`. An explicit `--gateway-url` or
 * `NEON_AI_GATEWAY_BASE_URL` wins and skips the API call.
 */
export const resolveGatewayBaseUrl = async (props: {
	apiClient: NeonApiClient;
	projectId: string;
	branchId: string;
	gatewayUrl?: string;
}): Promise<string> => {
	if (props.gatewayUrl) {
		return normalizeBaseUrl(props.gatewayUrl, "--gateway-url");
	}
	const fromEnv = process.env[GATEWAY_URL_ENV];
	if (fromEnv) {
		return normalizeBaseUrl(fromEnv, GATEWAY_URL_ENV);
	}
	let gateway: { enabled: boolean; base_url?: string };
	try {
		({ data: gateway } = await props.apiClient.getBranchAiGateway(
			props.projectId,
			props.branchId,
		));
	} catch (err) {
		const reason = notFoundReason(err);
		if (reason === "ai_gateway_unavailable") {
			throw gatewayUnavailable(props.branchId);
		}
		if (reason === "branch_not_found") {
			throw new Error(
				`Branch ${props.branchId} not found in project ${props.projectId}.`,
			);
		}
		throw err;
	}
	if (!gateway.enabled || !gateway.base_url) {
		throw gatewayUnavailable(props.branchId);
	}
	return normalizeBaseUrl(gateway.base_url, "The branch's AI Gateway URL");
};

export type GatewayCredential = {
	tokenId: string;
	/** Kept in memory and handed to Claude Code only through its environment. */
	token: string;
	expiresAt: string;
};

export const mintGatewayCredential = async (props: {
	apiClient: NeonApiClient;
	projectId: string;
	branchId: string;
	branchName: string;
	ttlMs: number;
	now?: Date;
}): Promise<GatewayCredential> => {
	const now = props.now ?? new Date();
	const expiresAt = new Date(now.getTime() + props.ttlMs).toISOString();
	const { data } = await retryOnLock(() =>
		props.apiClient.createCredential(props.projectId, props.branchId, {
			name: credentialName(props.branchName, now),
			scopes: ["ai_gateway:invoke"],
			principal_type: "user",
			expires_at: expiresAt,
		}),
	);
	if (!data.api_token) {
		throw new Error(
			`The new credential ${data.token_id} came back without an api_token.`,
		);
	}
	return { tokenId: data.token_id, token: data.api_token, expiresAt };
};

/** Best effort: the credential expires on its own, so a failure only warns. */
export const revokeGatewayCredential = async (props: {
	apiClient: NeonApiClient;
	projectId: string;
	branchId: string;
	credential: GatewayCredential;
}): Promise<void> => {
	const { tokenId, expiresAt } = props.credential;
	try {
		await props.apiClient.revokeCredential(
			props.projectId,
			props.branchId,
			tokenId,
		);
	} catch (err) {
		log.warning(
			`Could not revoke the gateway credential ${tokenId}; it expires on its own at ${expiresAt}. ` +
				`Revoke it now with: neon credentials revoke ${tokenId} --project-id ${props.projectId} --branch ${props.branchId}` +
				` (${err instanceof Error ? err.message : String(err)})`,
		);
	}
};

/** The catalog check gives up after this; an unread catalog never blocks the launch. */
const CATALOG_TIMEOUT_MS = 10_000;

/**
 * After the mint: whether the account can serve the models this launch needs, from one GET of
 * the branch gateway's `/v1/models`. Warns as `neon env pull` does (credits, a reduced model
 * set), and fails when one of `models` is not enabled. An unreadable catalog stays silent.
 */
export const checkAccountModels = async (props: {
	baseUrl: string;
	token: string;
	models: readonly string[];
	projectId: string;
	branchId: string;
	signal: AbortSignal;
}): Promise<void> => {
	const catalog = await fetchGatewayCatalog(
		props.baseUrl,
		props.token,
		AbortSignal.any([
			props.signal,
			AbortSignal.timeout(CATALOG_TIMEOUT_MS),
		]),
	);
	const moreModelsUrl = aiGatewayModelsUrl(props.projectId, props.branchId);
	const notice = buildAiGatewayNotice({
		catalog: catalog ?? undefined,
		moreModelsUrl,
	});
	if (notice) log.warning(notice.message);
	if (!catalog) return;
	const enabled = new Set(catalog.enabledIds);
	const missing = [...new Set(props.models)].filter(
		(model) => !enabled.has(model),
	);
	if (missing.length > 0) {
		throw new Error(
			`The AI Gateway doesn't serve ${missing.join(", ")} to this account, so Claude Code can't start on it. ` +
				`Pick another model with --model, or request access: ${moreModelsUrl}`,
		);
	}
};
