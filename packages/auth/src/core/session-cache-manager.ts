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
	/**
	 * Bumped at every identity change this tab makes or hears of: caching a
	 * session for another user than the known one, a sign-in (including one
	 * that ends in a two-factor challenge), a sign-up, a sign-out here or in
	 * another tab, another tab reporting a session change, and a verify that
	 * records a pending sign-in.
	 */
	private generation = 0;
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
		// Caching another user than the known one is an identity change, so a
		// fetch started before it can no longer change the user.
		if (data.user?.id !== this.knownUserId) {
			this.generation += 1;
		}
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
	 * Leaves the sign-out guard alone: only a completed sign-out or a full
	 * clear lifts it.
	 */
	clearCachedSession(): void {
		const currentSessionData = this.cache.get();
		if (currentSessionData) {
			this.lastSessionData = currentSessionData;
		}
		this.cache.clear();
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
		}
	}

	/**
	 * Record an explicit sign-in, sign-up, challenge or sign-out in this tab,
	 * or a sign-out in another tab.
	 * It supersedes a pending two-factor sign-in, and a session fetch started
	 * before it can no longer change or restore the user.
	 */
	recordIdentityChange(): void {
		this.pendingSignInUserId = undefined;
		this.generation += 1;
	}

	/**
	 * Record that another tab changed its session without sending it. Fetches
	 * started before this may describe a session that is gone; unlike an
	 * explicit operation here, it leaves a pending sign-in in place.
	 */
	recordExternalSessionChange(): void {
		this.generation += 1;
	}

	/**
	 * The generation a session fetch records when it starts. A fetch that
	 * started at the current generation began after the latest identity
	 * change, so its response reflects the server after it.
	 */
	currentGeneration(): number {
		return this.generation;
	}

	/**
	 * Adopt a session another tab broadcast. A broadcast has no start time, so
	 * while a sign-in is pending only the pending user's session is adopted;
	 * any other is stale and dropped. Adopting the pending user's session ends
	 * the pending sign-in, because the other tab has announced it. Returns
	 * whether the session was adopted.
	 */
	adoptBroadcastSession(data: CachedSessionData): boolean {
		const pendingUserId = this.pendingSignInUserId;
		if (pendingUserId !== undefined && data.user?.id !== pendingUserId) {
			return false;
		}
		this.setCachedSession(data);
		if (pendingUserId !== undefined) {
			this.pendingSignInUserId = undefined;
		}
		return true;
	}

	/**
	 * Store a fetched session and report the auth event it implies.
	 *
	 * A fetch is fresh when it started at the current generation, after the
	 * latest identity change this tab made; one with no recorded start is not.
	 * The pending two-factor user's session is always a sign-in. Any other
	 * user than the pending or known one is accepted only from a fresh fetch,
	 * as a sign-in that drops the previous user's session; from a stale fetch
	 * it is neither cached nor announced. While a sign-in is pending, a stale
	 * session for the known user is dropped too, and so is any stale session
	 * when no user is known, such as after a challenge or sign-out.
	 */
	applyFetchedSession(
		data: CachedSessionData,
		fetchGeneration?: number,
	): "SIGN_IN" | "TOKEN_REFRESH" | null {
		const pendingUserId = this.pendingSignInUserId;
		const fresh = fetchGeneration === this.generation;
		const userId = data.user?.id;
		let signIn: boolean;
		if (pendingUserId !== undefined && userId === pendingUserId) {
			signIn = true;
		} else if (pendingUserId !== undefined) {
			if (!fresh) {
				return null;
			}
			signIn = userId !== this.knownUserId;
		} else if (this.knownUserId && userId !== this.knownUserId) {
			if (!fresh) {
				return null;
			}
			signIn = true;
		} else if (!this.knownUserId && !fresh) {
			return null;
		} else {
			signIn = false;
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
		if (this.invalidated) {
			return null;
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
