import pkg from "../pkg.js";

/**
 * Launch-time half of `neon claude --smart-routing`: find the models this gateway can serve
 * and ask its router which of them it can route between. The per-subagent half is the
 * plugin's PreToolUse hook (`route_hook.ts`).
 */

export const DEFAULT_ROUTER_NAME = "stable";

/** The router takes at most this many options per request. */
export const MAX_ROUTE_OPTIONS = 128;

const ROUTES_PATH = "/ai-gateway/routing/v1/routes";

/**
 * All of launch-time discovery (the listing pages and `routes:validate`) shares this budget,
 * so a slow gateway delays the launch by at most this much. The hook has its own, per spawn.
 */
export const DISCOVERY_BUDGET_MS = 10_000;

/** A catalog this many pages long is a paging bug, not a catalog. */
const MAX_MODEL_PAGES = 20;

const LAUNCH_USER_AGENT = `neon-cli/${pkg.version} (neon-claude)`;

/** A model's per-token USD prices, as the gateway's model listing gives them. */
export type ModelPricing = Record<string, unknown>;

/** Either the models to route between (2 or more), or why routing is off for this launch. */
export type SmartRoutingPlan =
	| { models: string[]; pricing: Record<string, ModelPricing> }
	| { unavailable: string };

class RoutingUnavailable extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The gateway's `{"error":{"message"}}`, trimmed, if the body has one. */
const errorMessage = (text: string): string | undefined => {
	try {
		const body: unknown = JSON.parse(text);
		const message =
			isObject(body) && isObject(body.error)
				? body.error.message
				: undefined;
		return typeof message === "string" && message
			? message.slice(0, 200)
			: undefined;
	} catch {
		return undefined;
	}
};

const httpFailure = (what: string, status: number, text: string) => {
	const message = errorMessage(text);
	return new RoutingUnavailable(
		`${what} (HTTP ${status}${message ? `: ${message}` : ""})`,
	);
};

/** One JSON request with the launch's credential. The token never goes into an error. */
const requestJson = async (
	what: string,
	url: string,
	token: string,
	signal: AbortSignal,
	body?: unknown,
): Promise<{ status: number; text: string }> => {
	try {
		const response = await fetch(url, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json",
				"User-Agent": LAUNCH_USER_AGENT,
				...(body === undefined
					? { "anthropic-version": "2023-06-01" }
					: { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal,
		});
		return { status: response.status, text: await response.text() };
	} catch (err) {
		if (signal.aborted) {
			const reason: unknown = signal.reason;
			throw new RoutingUnavailable(
				`${what} failed (${reason instanceof Error && reason.name === "TimeoutError" ? "timed out" : "interrupted"})`,
			);
		}
		// fetch wraps the network error, whose code (ECONNREFUSED, ENOTFOUND) is the useful part.
		const inner = (err as { cause?: unknown } | undefined)?.cause;
		const cause =
			isObject(inner) && "code" in inner
				? String(inner.code)
				: err instanceof Error
					? err.message
					: String(err);
		throw new RoutingUnavailable(`${what} failed (${cause})`);
	}
};

/**
 * Every enabled model in the gateway's Anthropic-dialect catalog, in catalog order, and the
 * `pricing` of those that list one (for the plugin's spend estimates).
 */
const listEnabledModels = async (
	baseUrl: string,
	token: string,
	signal: AbortSignal,
): Promise<{ models: string[]; pricing: Record<string, ModelPricing> }> => {
	const models: string[] = [];
	const pricing: Record<string, ModelPricing> = {};
	let afterId: string | undefined;
	for (let page = 0; page < MAX_MODEL_PAGES; page++) {
		const url = new URL(`${baseUrl}/anthropic/v1/models`);
		url.searchParams.set("limit", "1000");
		if (afterId) url.searchParams.set("after_id", afterId);
		const { status, text } = await requestJson(
			"listing models",
			url.toString(),
			token,
			signal,
		);
		if (status !== 200)
			throw httpFailure("listing models failed", status, text);
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			body = undefined;
		}
		if (!isObject(body) || !Array.isArray(body.data)) {
			throw new RoutingUnavailable(
				"listing models returned an unexpected response",
			);
		}
		for (const item of body.data) {
			if (
				isObject(item) &&
				item.enabled === true &&
				typeof item.id === "string"
			) {
				models.push(item.id);
				if (isObject(item.pricing)) pricing[item.id] = item.pricing;
			}
		}
		if (body.has_more !== true || typeof body.last_id !== "string") {
			return { models: [...new Set(models)], pricing };
		}
		afterId = body.last_id;
	}
	throw new RoutingUnavailable("listing models did not finish paging");
};

/**
 * At most MAX_ROUTE_OPTIONS models. Under the cap the catalog order is kept; over it,
 * Claude models go first so routing keeps the parent's own family.
 */
export const capRouteModels = (models: readonly string[]): string[] => {
	if (models.length <= MAX_ROUTE_OPTIONS) return [...models];
	const claude = models.filter((model) => model.startsWith("claude-"));
	const rest = models.filter((model) => !model.startsWith("claude-"));
	return [...claude, ...rest].slice(0, MAX_ROUTE_OPTIONS);
};

const routeOptions = (models: readonly string[]) =>
	models.map((model) => ({ model, harness: "claude" as const }));

/** The models `routes:validate` says the router can choose between. */
const validateModels = async (
	baseUrl: string,
	token: string,
	models: string[],
	routerName: string,
	signal: AbortSignal,
): Promise<string[]> => {
	const { status, text } = await requestJson(
		"routes:validate",
		`${baseUrl}${ROUTES_PATH}:validate`,
		token,
		signal,
		{
			route_options: routeOptions(models),
			route_selector: { router_name: routerName },
		},
	);
	if (status === 404) {
		throw new RoutingUnavailable(
			"smart routing isn't available for this account (HTTP 404)",
		);
	}
	if (status === 400) {
		throw httpFailure("the gateway rejected the model list", status, text);
	}
	if (status !== 200)
		throw httpFailure("routes:validate failed", status, text);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	if (
		!isObject(body) ||
		typeof body.is_supported !== "boolean" ||
		!Array.isArray(body.eligible_route_options)
	) {
		throw new RoutingUnavailable(
			"routes:validate returned an unexpected response",
		);
	}
	const offered = new Set(models);
	const eligible = body.eligible_route_options
		.map((option) => (isObject(option) ? option.model : undefined))
		.filter(
			(model): model is string =>
				typeof model === "string" && offered.has(model),
		);
	const unique = [...new Set(eligible)];
	// The gateway answers a single kept option itself with is_supported false, so the count
	// is checked first: one model has nothing to route between either way.
	if (unique.length < 2) {
		throw new RoutingUnavailable(
			`only ${unique.length} model${unique.length === 1 ? " is" : "s are"} eligible for routing`,
		);
	}
	if (!body.is_supported) {
		throw new RoutingUnavailable(
			"the router does not support this model list",
		);
	}
	return unique;
};

/**
 * Lists the gateway's models and validates them with its router, within one total budget
 * that `signal` (the launcher's Ctrl+C) can also cut short. Never throws: anything that goes
 * wrong is a reason to launch without routing.
 */
export const prepareSmartRouting = async (props: {
	baseUrl: string;
	token: string;
	routerName: string;
	signal?: AbortSignal;
	budgetMs?: number;
}): Promise<SmartRoutingPlan> => {
	const budget = AbortSignal.timeout(props.budgetMs ?? DISCOVERY_BUDGET_MS);
	const signal = props.signal
		? AbortSignal.any([props.signal, budget])
		: budget;
	try {
		const listed = await listEnabledModels(
			props.baseUrl,
			props.token,
			signal,
		);
		const models = capRouteModels(listed.models);
		if (models.length < 2) {
			return {
				unavailable: `only ${models.length} model${models.length === 1 ? " is" : "s are"} enabled on the gateway`,
			};
		}
		return {
			models: await validateModels(
				props.baseUrl,
				props.token,
				models,
				props.routerName,
				signal,
			),
			pricing: listed.pricing,
		};
	} catch (err) {
		return {
			unavailable: err instanceof Error ? err.message : String(err),
		};
	}
};
