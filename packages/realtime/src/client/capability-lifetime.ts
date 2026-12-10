import { monotonicNow } from "./connection/timer.js";

/**
 * Realtime ends a subscription exactly at its capability's expiry, then
 * forgets its live ID. A `renew` or `unsubscribe` that reaches Realtime later
 * names an unknown live ID, which closes the whole connection with
 * `protocol_error`. The client sends either message only while the capability
 * the server holds still has at least this much life left.
 *
 * The margin covers the message waiting in the socket's send buffer, one-way
 * delivery, and Realtime's processing, which together are normally well under
 * a second. Being wrong in the safe direction only costs a resubscribe, while
 * being late costs every subscription on the connection, so the margin is
 * several times the expected delay.
 */
export const RENEW_SAFETY_MARGIN_MS = 5_000;

/**
 * Time to allow the application's `refreshQuery` callback, normally one HTTPS
 * round trip to the application's server, which seals a new capability. This
 * covers a slow mobile network or a few of the controller's 1 s retries.
 */
const REFRESH_CALLBACK_BUDGET_MS = 5_000;

/**
 * Refresh no later than this before expiry: the callback's budget, then the
 * renewal's own safety margin. It applies to short-lived capabilities, where a
 * fraction of the lifetime would leave too little time.
 */
const MIN_REFRESH_LEAD_MS = REFRESH_CALLBACK_BUDGET_MS + RENEW_SAFETY_MARGIN_MS;

/**
 * Refresh when a third of the lifetime remains. For the SDK's 60 s
 * capabilities that is 20 s: the callback gets 15 s, three times its budget,
 * to succeed before the renewal margin starts. Each capability serves two
 * thirds of its life, so refreshes happen 1.5 times as often as the lifetime
 * alone would require.
 */
const REFRESH_LEAD_FRACTION = 1 / 3;

/** `iat` and `exp` are whole seconds, so `iat` can be up to 1 s early. */
const CLAIM_PRECISION_MS = 1_000;

/** How long before expiry to refresh a capability with the given lifetime. */
export function refreshLeadMs(lifetimeMs: number): number {
	return Math.max(MIN_REFRESH_LEAD_MS, lifetimeMs * REFRESH_LEAD_FRACTION);
}

/** A reading of both local clocks, taken at one moment. */
export interface ClockReading {
	readonly monotonic: number;
	readonly wall: number;
}

export function readClock(): ClockReading {
	return { monotonic: monotonicNow(), wall: Date.now() };
}

/** The timing fields of a sealed query, when the caller has them. */
export interface CapabilityTiming {
	/** Capability expiry as Unix milliseconds. */
	readonly expiresAt?: number;
	/** Capability issue time as Unix milliseconds. */
	readonly issuedAt?: number;
}

/**
 * A capability's remaining lifetime, measured on the local clocks from the
 * moment the client learned of it, rather than by comparing `expiresAt` with
 * a local clock that may be skewed against the issuer's.
 */
export class CapabilityLifetime {
	constructor(
		/** Full lifetime, used to choose how early to refresh. */
		readonly lifetimeMs: number,
		private readonly anchor: ClockReading,
		private readonly remainingAtAnchorMs: number,
	) {}

	/**
	 * A lower bound on the remaining lifetime. Elapsed time is the larger of
	 * the two clocks: the monotonic clock ignores wall-clock corrections, and
	 * the wall clock keeps advancing while the device sleeps, which can pause
	 * the monotonic one.
	 */
	remainingMs(now: ClockReading = readClock()): number {
		const elapsed = Math.max(
			now.monotonic - this.anchor.monotonic,
			now.wall - this.anchor.wall,
		);
		return this.remainingAtAnchorMs - elapsed;
	}

	/** Whether a message sent now still reaches Realtime before expiry. */
	reachable(now?: ClockReading): boolean {
		return this.remainingMs(now) >= RENEW_SAFETY_MARGIN_MS;
	}
}

const lifetimes = new WeakMap<object, CapabilityLifetime>();

/**
 * Return the lifetime of a sealed query, recording it the first time the
 * client sees the query. Pass `requestedAt` when the query was just obtained
 * by a request that started at that reading: the capability cannot have been
 * issued before the request started, which bounds its age without trusting
 * the local wall clock. Returns `undefined` when the query has no expiry.
 */
export function capabilityLifetime(
	query: CapabilityTiming,
	requestedAt?: ClockReading,
): CapabilityLifetime | undefined {
	const recorded = lifetimes.get(query);
	if (recorded) return recorded;
	const { expiresAt, issuedAt } = query;
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))
		return undefined;
	const validIssuedAt =
		typeof issuedAt === "number" &&
		Number.isFinite(issuedAt) &&
		issuedAt < expiresAt
			? issuedAt
			: undefined;
	const now = readClock();
	let lifetime: CapabilityLifetime;
	if (validIssuedAt === undefined) {
		// Without an issue time, the local wall clock is all there is.
		const remaining = expiresAt - now.wall;
		lifetime = new CapabilityLifetime(remaining, now, remaining);
	} else {
		const lifetimeMs = expiresAt - validIssuedAt;
		lifetime = requestedAt
			? new CapabilityLifetime(
					lifetimeMs,
					requestedAt,
					lifetimeMs - CLAIM_PRECISION_MS,
				)
			: // Its age is unknown: trust the wall clock, but never beyond the
				// full lifetime, so a slow local clock cannot extend it.
				new CapabilityLifetime(
					lifetimeMs,
					now,
					Math.min(lifetimeMs, expiresAt - now.wall),
				);
	}
	lifetimes.set(query, lifetime);
	return lifetime;
}
