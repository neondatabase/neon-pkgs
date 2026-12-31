import { createConfig } from "../client/client/index.js";
import type { ResolvedConfig } from "./context.js";
import { resolveTimeoutMs } from "./deadline.js";
import { NeonError } from "./errors.js";
import { createClient } from "./raw-wrap.js";
import { resolveRetries } from "./retry.js";
import type { WaitBudget } from "./wait.js";

const DEFAULT_BASE_URL = "https://console.neon.tech/api/v2";

/** Options accepted by {@link createNeonClient}. */
export interface NeonConfig<Throw extends boolean = false> {
	/**
	 * Your Neon API key, or a function returning it (sync or async — handy for refreshing
	 * short-lived tokens). Used as a Bearer credential on every request. A missing or
	 * empty string throws a `"client"`-kind error at construction; a function that later
	 * returns empty is not checked here.
	 */
	apiKey: string | (() => string | Promise<string>);
	/**
	 * When `true`, methods return the resource directly and throw a `NeonError` on failure.
	 * When `false` (default), they return `{ data, error }`. Overridable per call.
	 */
	throwOnError?: Throw;
	/**
	 * Omit to use per-method defaults: `projects.create`, `projects.createAndConnect`,
	 * `branches.create`, `branches.createAndConnect`, and `postgres.roles.update`
	 * poll until operations finish. `realtime.enable` polls until the Realtime state
	 * is no longer pending. Set `false` to disable polling on those methods.
	 * Set `true` to poll on every mutation that returns operations and on the
	 * `realtime` mutations. Overridable per call.
	 */
	waitForReadiness?: boolean;
	/** Tuning for the readiness poller (interval / timeout). Not a per-call abort. */
	wait?: WaitBudget;
	/**
	 * Number of automatic retries on always-safe statuses (423/429/503), and on a
	 * `GET` that answered 500 or 502 or whose connection dropped before a response.
	 * Default 2. Covers each list page and each readiness poll; a poll's retries count
	 * against `wait.timeoutMs`.
	 * A 401 to an OAuth token is retried once, after a second; a 401 to an API key
	 * (`napi_…`) is not retried.
	 * `0` disables retries. Non-integer, negative, `NaN`, or `Infinity` throws a
	 * `"client"`-kind error at construction.
	 */
	retries?: number;
	/**
	 * Deadline in milliseconds for a single request **and** its retries, after which the
	 * call resolves with a `NeonTimeoutError` and the request is aborted. Overridable per
	 * call.
	 *
	 * Unset by default: calls are unbounded, as they have always been. Set it to bound
	 * them, and pass `Infinity` on a call that needs to opt back out of a client-wide
	 * value — a large `storage.objects.get` download or a `functions.deploy` upload, say.
	 *
	 * Separate from `wait.timeoutMs`, which budgets readiness polling rather than a
	 * request.
	 */
	requestTimeoutMs?: number;
	/** Override the API base URL. Defaults to `https://console.neon.tech/api/v2`. */
	baseUrl?: string;
	/** Custom `fetch` implementation (e.g. for proxies, tests, or non-global runtimes). */
	fetch?: typeof fetch;
	/**
	 * Default organization id. Applied to project creation/listing and as the source org
	 * for transfers when not given explicitly. Not a `CallOptions` key — pass `org_id`
	 * on list/create, or `fromOrgId` on transfer.
	 */
	orgId?: string;
}

export function resolveConfig(config: NeonConfig<boolean>): ResolvedConfig {
	const apiKey = config.apiKey;
	if (
		typeof apiKey !== "function" &&
		(typeof apiKey !== "string" || apiKey === "")
	) {
		throw new NeonError(
			"createNeonClient: `apiKey` is required — pass a string or a function returning one.",
			"client",
		);
	}
	const auth = typeof apiKey === "function" ? apiKey : () => apiKey;

	const client = createClient(
		createConfig({
			auth,
			baseUrl: config.baseUrl ?? DEFAULT_BASE_URL,
			...(config.fetch ? { fetch: config.fetch } : {}),
		}),
	);

	return {
		client,
		throwOnError: config.throwOnError ?? false,
		retries: resolveRetries(config.retries),
		requestTimeoutMs: resolveTimeoutMs(config.requestTimeoutMs),
		waitForReadiness: config.waitForReadiness,
		waitOptions: config.wait ?? {},
		orgId: config.orgId,
	};
}
