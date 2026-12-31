import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import type { BetterAuthClientOptions } from "better-auth/client";
import {
	adminClient,
	emailOTPClient,
	jwtClient,
	magicLinkClient,
	organizationClient,
	phoneNumberClient,
	twoFactorClient,
} from "better-auth/client/plugins";
import { anonymousTokenClient } from "../plugins/anonymous-token";
import type { BetterAuthInstance } from "../types";
import { isBrowserPage } from "../utils/browser";
import { createAdapterClientInfoInjector } from "../utils/client-info";
import type { NeonAuthAdapterName } from "./adapter-name";
import { createHttpResponseError } from "./better-auth-helpers";
import {
	BETTER_AUTH_METHODS_CACHE,
	BETTER_AUTH_METHODS_HOOKS,
	BETTER_AUTH_METHODS_IN_FLIGHT_REQUESTS,
	deriveBetterAuthMethodFromUrl,
	initBroadcastChannel,
	SESSION_FETCH_GENERATIONS,
} from "./better-auth-methods";
import { fetchLinkResult } from "./link-result";

export interface NeonAuthAdapterCoreAuthOptions
	extends Omit<BetterAuthClientOptions, "plugins"> {
	/** Configure the two-factor challenge redirect used after password sign-in. */
	twoFactor?: Parameters<typeof twoFactorClient>[0];
}

export const FORCE_FETCH_HEADER = "X-Force-Fetch";

const coreBetterAuthClientPlugins = [
	jwtClient(),
	adminClient(),
	organizationClient(),
	emailOTPClient(),
	magicLinkClient(),
	phoneNumberClient(),
	anonymousTokenClient(),
] satisfies BetterAuthClientOptions["plugins"];

// The OAuth provider plugin's inferred type embeds the whole server plugin and
// cannot be serialized into a declaration file, so the list is annotated to
// refer to the package export instead.
const supportedBetterAuthClientPlugins: (
	| (typeof coreBetterAuthClientPlugins)[number]
	| ReturnType<typeof oauthProviderClient>
)[] = [...coreBetterAuthClientPlugins, oauthProviderClient()];

export type SupportedBetterAuthClientPlugins = Array<
	| (typeof supportedBetterAuthClientPlugins)[number]
	| ReturnType<typeof twoFactorClient>
>;

export abstract class NeonAuthAdapterCore {
	protected betterAuthOptions: BetterAuthClientOptions & {
		plugins: SupportedBetterAuthClientPlugins;
		fetchOptions: {
			throw: false;
		};
	};

	/**
	 * Better Auth adapter implementing the NeonAuthClient interface.
	 * See CLAUDE.md for architecture details and API mappings.
	 */

	//#region Constructor
	constructor(betterAuthClientOptions: NeonAuthAdapterCoreAuthOptions) {
		const { twoFactor, ...clientOptions } = betterAuthClientOptions;
		const Adapter = new.target as {
			readonly adapterName?: NeonAuthAdapterName;
		};
		const injectClientInfo = createAdapterClientInfoInjector(
			Adapter.adapterName,
		);
		// Preserve user's onSuccess callback if they provided one
		const userOnSuccess = betterAuthClientOptions.fetchOptions?.onSuccess;
		const userOnRequest = betterAuthClientOptions.fetchOptions?.onRequest;

		this.betterAuthOptions = {
			...clientOptions,
			plugins: [
				...supportedBetterAuthClientPlugins,
				twoFactorClient(twoFactor),
			],
			fetchOptions: {
				...clientOptions.fetchOptions,
				throw: false,
				onRequest: (request) => {
					const url = request.url;
					const method = deriveBetterAuthMethodFromUrl(
						url.toString(),
					);
					if (method) {
						BETTER_AUTH_METHODS_HOOKS[method].onRequest(request);
					}
					userOnRequest?.(request);
				},
				customFetchImpl: async (url, init) => {
					const headers = injectClientInfo(init?.headers);
					const send = isBrowserPage() ? fetch : fetchLinkResult;
					const betterAuthMethod = deriveBetterAuthMethodFromUrl(
						url.toString(),
					);
					const recordFetchGeneration = (generation: number) => {
						if (betterAuthMethod === "getSession" && init) {
							SESSION_FETCH_GENERATIONS.set(init, generation);
						}
					};
					// Skip deduplication if X-Force-Fetch header is present
					if (headers.has(FORCE_FETCH_HEADER)) {
						headers.delete(FORCE_FETCH_HEADER);
						recordFetchGeneration(
							BETTER_AUTH_METHODS_CACHE.currentGeneration(),
						);
						const response = await send(url, { ...init, headers });
						if (betterAuthMethod) {
							await BETTER_AUTH_METHODS_HOOKS[
								betterAuthMethod
							].onResponse?.(url, response);
						}

						if (!response.ok) {
							throw await createHttpResponseError(
								response,
								url.toString(),
							);
						}

						return response;
					}

					if (betterAuthMethod) {
						const response = await BETTER_AUTH_METHODS_HOOKS[
							betterAuthMethod
						].beforeFetch?.(url, init);
						if (response) {
							recordFetchGeneration(
								BETTER_AUTH_METHODS_CACHE.currentGeneration(),
							);
							return response;
						}
					}

					// Create body-aware deduplication key
					const method = init?.method || "GET";
					const body = init?.body || "";
					// A get-session started after an identity change must not join
					// one started before it, so its key carries the generation.
					const key =
						betterAuthMethod === "getSession"
							? `${method}:${url}:${body}:${BETTER_AUTH_METHODS_CACHE.currentGeneration()}`
							: `${method}:${url}:${body}`;

					// A caller that joins an in-flight request inherits the
					// generation that request started at, not its own.
					const { response, generation } =
						await BETTER_AUTH_METHODS_IN_FLIGHT_REQUESTS.deduplicate(
							key,
							async () => {
								const startedAt =
									BETTER_AUTH_METHODS_CACHE.currentGeneration();
								return {
									response: await send(url, {
										...init,
										headers,
									}),
									generation: startedAt,
								};
							},
						);
					recordFetchGeneration(generation);
					if (betterAuthMethod) {
						await BETTER_AUTH_METHODS_HOOKS[
							betterAuthMethod
						].onResponse?.(url, response);
					}

					if (!response.ok) {
						throw await createHttpResponseError(
							response,
							url.toString(),
						);
					}

					// Clone the response so each caller gets a fresh body stream
					// (Response bodies can only be read once, but deduplication shares the same Response)
					return response.clone();
				},
				onSuccess: async (ctx) => {
					// Capture JWT from any request that includes it
					const jwt = ctx.response.headers.get("set-auth-jwt");
					if (jwt) {
						// Inject JWT into response data BEFORE Better Auth processes it.
						// Better Auth will then update its internal state, triggering useSession.subscribe()
						// which will cache the session with JWT included (single cache-setting point).
						if (ctx.data?.session) {
							ctx.data.session.token = jwt;
						} else {
							console.warn(
								"[onSuccess] JWT found but no session data to inject into!",
							);
						}
					}

					const url = ctx.request.url.toString();
					const responseData = ctx.data;

					// Detect sign-in/sign-up
					const method = deriveBetterAuthMethodFromUrl(url);
					if (method) {
						BETTER_AUTH_METHODS_HOOKS[method].onSuccess(
							responseData,
							url,
							SESSION_FETCH_GENERATIONS.get(ctx.request),
						);
					}

					// Call user's onSuccess callback if they provided one
					await userOnSuccess?.(ctx);
				},
			},
		};

		initBroadcastChannel();
	}

	abstract getBetterAuthInstance(): BetterAuthInstance;

	/**
	 * Get JWT token for authenticated or anonymous access.
	 * Single source of truth for token retrieval logic.
	 *
	 * @param allowAnonymous - When true, fetches anonymous token if no session exists
	 * @returns JWT token string or null if unavailable
	 */
	async getJWTToken(allowAnonymous: boolean): Promise<string | null> {
		const client = this.getBetterAuthInstance();

		// First, try to get authenticated session JWT
		const session = await client.getSession();
		if (session.data?.session?.token) {
			return session.data.session.token;
		}

		// No authenticated session - check if anonymous access is allowed
		if (allowAnonymous) {
			const anonymousTokenResponse = await client.getAnonymousToken();
			return anonymousTokenResponse.data?.token ?? null;
		}

		// Anonymous access disabled - return null
		return null;
	}
}
