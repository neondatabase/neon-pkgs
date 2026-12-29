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
	/**
	 * The user a verified two-factor challenge signed in, until a session that
	 * reflects the server after that verify delivers SIGNED_IN, or an explicit
	 * auth operation in this tab supersedes it.
	 */
	private pendingSignInUserId: string | undefined;
	/** Bumped at every verify that records a pending sign-in. */
	private generation = 0;
	/** The generation of the verify that recorded the pending sign-in. */
	private pendingGeneration = 0;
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
		this.pendingSignInUserId = undefined;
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
	recordTwoFactorVerified(userId: string): void {
		if (this.knownUserId !== userId) {
			this.pendingSignInUserId = userId;
			this.generation += 1;
			this.pendingGeneration = this.generation;
		}
	}

	/**
	 * The generation a session fetch records when it starts. A fetch whose
	 * generation is at least the pending verify's started after that verify,
	 * so its response reflects the server after it.
	 */
	currentGeneration(): number {
		return this.generation;
	}

	/**
	 * Adopt a session another tab broadcast. A broadcast has no start time, so
	 * while a sign-in is pending only the pending user's session is adopted;
	 * any other is stale and dropped. Returns whether the session was adopted.
	 */
	adoptBroadcastSession(data: CachedSessionData): boolean {
		if (
			this.pendingSignInUserId !== undefined &&
			data.user?.id !== this.pendingSignInUserId
		) {
			return false;
		}
		this.setCachedSession(data);
		return true;
	}

	/**
	 * Store a fetched session and report the auth event it implies.
	 *
	 * While a verified sign-in is pending, a fetch started after the verify
	 * (`fetchGeneration` at least the pending one) reflects the server and is
	 * accepted for whichever user it returns. A fetch started before it, or
	 * one with no recorded start, is accepted only for the pending user;
	 * anything else is stale and neither cached nor announced. The pending
	 * user's session is a sign-in, and so is any user other than the known
	 * one, which also drops the previous user's session.
	 */
	applyFetchedSession(
		data: CachedSessionData,
		fetchGeneration?: number,
	): "SIGN_IN" | "TOKEN_REFRESH" | null {
		const pendingUserId = this.pendingSignInUserId;
		let signIn: boolean;
		if (pendingUserId === undefined) {
			signIn = Boolean(
				this.knownUserId && data.user?.id !== this.knownUserId,
			);
		} else if (data.user?.id === pendingUserId) {
			signIn = true;
		} else {
			const fresh =
				fetchGeneration !== undefined &&
				fetchGeneration >= this.pendingGeneration;
			if (!fresh) {
				return null;
			}
			signIn = data.user?.id !== this.knownUserId;
		}
		if (signIn) {
			if (this.invalidated) {
				return null;
			}
			this.clearSessionCache();
			this.pendingSignInUserId = undefined;
			this.setCachedSession(data);
			return "SIGN_IN";
		}
		this.pendingSignInUserId = undefined;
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
