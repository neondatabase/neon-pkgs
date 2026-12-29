import type { BetterAuthSession, BetterAuthUser } from "./better-auth-types";
import { TokenCache } from "./token-cache";

/**
 * Cached session data in Better Auth native format.
 * The adapter is responsible for mapping to/from its specific format (e.g., Supabase).
 */
export type CachedSessionData = {
	session: BetterAuthSession;
	user: BetterAuthUser;
};

/**
 * Manages in-memory session cache with TTL expiration.
 *
 * Built on TokenCache, adding session-specific features:
 * - Invalidation flag for sign-out scenarios
 * - Token refresh detection via lastSessionData comparison
 *
 * Example:
 * ```typescript
 * const cacheManager = new SessionCacheManager();
 * cacheManager.setCachedSession({ session, user });
 * const cached = cacheManager.getCachedSession();
 * ```
 */
export class SessionCacheManager {
	private cache = new TokenCache<CachedSessionData>();
	private lastSessionData: CachedSessionData | null = null;
	private invalidated = false;
	private pendingSignIn = false;
	/**
	 * The user of the last session this tab knew about. Unlike the cache it
	 * does not expire with the session token, so a slow enrollment still
	 * counts as the same user.
	 */
	private knownUserId: string | undefined;

	/**
	 * Get cached session if valid and not expired.
	 * Returns null if cache is invalid, expired, or doesn't exist.
	 */
	getCachedSession(): CachedSessionData | null {
		if (this.invalidated) {
			return null;
		}

		return this.cache.get();
	}

	/**
	 * Set cached session with JWT-based TTL.
	 * Skips caching if cache was invalidated (sign-out scenario).
	 */
	setCachedSession(data: CachedSessionData): void {
		// Check if cache was invalidated (signOut called during in-flight request)
		if (this.invalidated) {
			return;
		}

		// Store current cache data as lastSessionData before updating
		this.lastSessionData = this.cache.get();
		this.knownUserId = data.user?.id;

		this.cache.set(data, data.session.token);
	}

	/**
	 * Invalidate cache (marks as invalid but doesn't clear).
	 * Useful for sign-out scenarios where in-flight requests should not cache.
	 */
	invalidateSessionCache(): void {
		this.invalidated = true;
	}

	/**
	 * Clear cache completely.
	 */
	clearSessionCache(): void {
		this.cache.clear();
		this.lastSessionData = null;
		this.knownUserId = undefined;
		this.invalidated = false;
	}

	/**
	 * Forget a verified two-factor sign-in that has not been delivered yet.
	 * Kept apart from clearSessionCache because session stores clear the cache
	 * whenever they hold no session, which is exactly the state between a
	 * verify and the session fetch that delivers SIGNED_IN.
	 */
	clearPendingSignIn(): void {
		this.pendingSignIn = false;
	}

	/**
	 * Clear the cached entry while retaining it for token-refresh detection.
	 */
	clearCachedSession(): void {
		const currentSessionData = this.cache.get();
		if (currentSessionData) {
			this.lastSessionData = currentSessionData;
		}
		this.cache.clear();
		this.invalidated = false;
	}

	/**
	 * Record that a completed two-factor verification signed a user in, unless
	 * that user already holds the known session (an enrollment verify).
	 * Verify responses carry no session object, so SIGNED_IN waits for the
	 * session fetch that follows.
	 */
	recordTwoFactorVerified(userId: string | undefined): void {
		if (!this.knownUserId || this.knownUserId !== userId) {
			this.pendingSignIn = true;
		}
	}

	/**
	 * Store a fetched session and report the auth event it implies.
	 * A different user than the known session is a sign-in, never a refresh,
	 * and the previous user's session is dropped rather than kept for
	 * comparison.
	 */
	applyFetchedSession(
		data: CachedSessionData,
	): "SIGN_IN" | "TOKEN_REFRESH" | null {
		const switchedUser = Boolean(
			this.knownUserId && this.knownUserId !== data.user?.id,
		);
		if (this.pendingSignIn || switchedUser) {
			if (this.invalidated) {
				return null;
			}
			this.clearSessionCache();
			this.pendingSignIn = false;
			this.setCachedSession(data);
			return "SIGN_IN";
		}
		const refreshed = this.wasTokenRefreshed(data);
		this.setCachedSession(data);
		return refreshed ? "TOKEN_REFRESH" : null;
	}

	/**
	 * Check if token was refreshed by comparing tokens with previous session.
	 * Returns true if tokens differ (token was refreshed), false otherwise.
	 */
	wasTokenRefreshed(data: CachedSessionData): boolean {
		if (!this.lastSessionData?.session?.token || !data?.session?.token) {
			return false;
		}
		return (
			this.lastSessionData.user?.id === data.user?.id &&
			this.lastSessionData.session.token !== data.session.token
		);
	}
}
