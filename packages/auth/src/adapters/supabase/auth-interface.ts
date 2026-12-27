import type { AuthClient as UpstreamAuthClient } from "@supabase/auth-js";
import { type AuthApiError, isAuthApiError } from "@supabase/auth-js";

type _UpstreamAuthClientInstance = InstanceType<typeof UpstreamAuthClient>;
type _AuthClientBase = {
	[K in keyof _UpstreamAuthClientInstance as _UpstreamAuthClientInstance[K] extends never
		? never
		: K]: _UpstreamAuthClientInstance[K]; // This filters out protected/private members by checking if they are accessible
};

export type SupabaseAuthClientInterface = _AuthClientBase;

export type TwoFactorChallengeError = AuthApiError & {
	code: "two_factor_challenge";
	twoFactorMethods?: string[];
};

export function isTwoFactorChallengeError(
	error: unknown,
): error is TwoFactorChallengeError {
	return isAuthApiError(error) && error.code === "two_factor_challenge";
}

// Re-export error types for auth handling
export {
	AuthApiError,
	AuthError,
	isAuthApiError,
	isAuthError,
} from "@supabase/auth-js";
