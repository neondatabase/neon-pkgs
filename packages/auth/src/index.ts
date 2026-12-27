// NeonAuth factory and types

export type { TwoFactorChallengeError } from "./adapters/supabase/auth-interface";
// Auth error classes + type guards. Documented in llms.txt as the public
// surface for `instanceof AuthApiError` / `instanceof AuthError` narrowing.
export {
	AuthApiError,
	AuthError,
	isAuthApiError,
	isAuthError,
	isTwoFactorChallengeError,
} from "./adapters/supabase/auth-interface";
/**
 * @internal Used by @neon/neon-js to label X-Neon-Client-Info; not a supported API.
 */
export { getAdapterName } from "./core/adapter-name";
export type { AuthHttpError } from "./core/better-auth-helpers";
export type {
	NeonAuth,
	NeonAuthAdapter,
	NeonAuthConfig,
	NeonAuthPublicApi,
} from "./neon-auth";
export { createAuthClient, createInternalNeonAuth } from "./neon-auth";
export type { ReactBetterAuthClient, VanillaBetterAuthClient } from "./types";
export { BETTER_AUTH_VERSION } from "./utils/better-auth-version";
