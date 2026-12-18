import { monotonicNow } from "./connection/timer.js";

/**
 * Realtime ends a subscription exactly when its capability expires and then
 * forgets its live ID. A `renew` or `unsubscribe` naming that ID afterwards is
 * a protocol violation that closes the whole connection. The client therefore
 * sends either message only while its estimate of the capability's remaining
 * life is at least this margin.
 *
 * Policy value: one shared headroom, not separate allowances. It must cover
 * both how far the estimate below overstates the time Realtime will allow
 * (local clock error, the issuer's clock differing from Realtime's) and how
 * long the frame takes to reach Realtime and be processed. Errors that are
 * each smaller can add up past it: for example, Realtime's clock 4 s ahead
 * plus 3 s of delivery makes a frame sent with an estimated 6 s left late.
 */
export const CONTROL_FRAME_MARGIN_MS = 5_000;

/**
 * Policy values: refresh when a third of the capability's lifetime or 10 s
 * remain, whichever comes first. For the SDK's 60 s capabilities this is
 * 20 s, which leaves the app's `refreshQuery` about 15 s before the margin
 * above starts. That assumes the callback normally resolves within a few
 * seconds; a slower callback ends in a resubscribe rather than a renew.
 */
const REFRESH_LEAD_FRACTION = 1 / 3;
const MIN_REFRESH_LEAD_MS = 10_000;

/** The timing fields of a sealed query, when the caller has them. */
export interface CapabilityTiming {
	/** Capability expiry as Unix milliseconds. */
	readonly expiresAt?: number;
	/** Capability issue time as Unix milliseconds. */
	readonly issuedAt?: number;
}

export interface ClockReading {
	readonly monotonic: number;
	readonly wall: number;
}

function readClock(): ClockReading {
	return { monotonic: monotonicNow(), wall: Date.now() };
}

/**
 * An estimate of how long one capability has left, recorded when the client
 * received it. The client cannot tell a freshly issued capability from a
 * cached, server-rendered or otherwise aged one, and cannot read Realtime's
 * clock. So it takes the smallest of these heuristics, each of which is too
 * high in a different situation:
 *
 * 1. `expiresAt` against the local wall clock now. Too high when the local
 *    clock is behind Realtime's, or was set back since receipt.
 * 2. `expiresAt` against the local wall clock at receipt, less the time
 *    elapsed since on the monotonic clock. Too high when the local clock is
 *    behind, or the device slept and paused the monotonic clock.
 * 3. The full lifetime, `expiresAt - issuedAt`, less the monotonic time since
 *    receipt. Needs `issuedAt`. Too high for a capability that was already
 *    old when received, or after a sleep that paused the monotonic clock.
 *
 * The estimate is still too high for a capability received old on a device
 * whose clock is behind, and does not account for Realtime's clock differing
 * from the issuer's.
 */
export class CapabilityDeadline {
	private constructor(
		private readonly expiresAt: number | undefined,
		private readonly lifetimeMs: number | undefined,
		private readonly receivedAt: ClockReading,
		private readonly refreshLeadMs: number,
	) {}

	/**
	 * Record a capability received now, or by a request that started at
	 * `receivedAt`, which makes estimates 2 and 3 more cautious.
	 */
	static of(
		query: CapabilityTiming,
		receivedAt: ClockReading = readClock(),
	): CapabilityDeadline {
		const { expiresAt, issuedAt } = query;
		if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))
			return new CapabilityDeadline(undefined, undefined, receivedAt, 0);
		const lifetimeMs =
			typeof issuedAt === "number" &&
			Number.isFinite(issuedAt) &&
			issuedAt < expiresAt
				? expiresAt - issuedAt
				: undefined;
		const refreshLeadMs = Math.max(
			MIN_REFRESH_LEAD_MS,
			(lifetimeMs ?? expiresAt - receivedAt.wall) * REFRESH_LEAD_FRACTION,
		);
		return new CapabilityDeadline(
			expiresAt,
			lifetimeMs,
			receivedAt,
			refreshLeadMs,
		);
	}

	/** Start of a request whose result should be recorded with `of()`. */
	static requestStarted(): ClockReading {
		return readClock();
	}

	/** Estimated remaining lifetime; infinite for a query without expiry. */
	remainingMs(): number {
		if (this.expiresAt === undefined) return Number.POSITIVE_INFINITY;
		const now = readClock();
		const sinceReceipt = Math.max(
			0,
			now.monotonic - this.receivedAt.monotonic,
		);
		return Math.min(
			this.expiresAt - now.wall,
			this.expiresAt - this.receivedAt.wall - sinceReceipt,
			(this.lifetimeMs ?? Number.POSITIVE_INFINITY) - sinceReceipt,
		);
	}

	/** Milliseconds until the capability should be refreshed. */
	refreshDueInMs(): number {
		return this.remainingMs() - this.refreshLeadMs;
	}

	/**
	 * Whether a `renew` or `unsubscribe` sent now is expected to reach Realtime
	 * before the capability expires. See `CONTROL_FRAME_MARGIN_MS`.
	 */
	addressable(): boolean {
		return this.remainingMs() >= CONTROL_FRAME_MARGIN_MS;
	}

	/**
	 * Whether the capability's lifetime still covers the margin, judged only by
	 * the time since receipt (the larger of the monotonic and wall-clock
	 * elapsed times), not by the wall clock's reading. Unlike `addressable()`,
	 * a device clock that runs ahead doesn't make this false. Without
	 * `issuedAt` the lifetime is unknown, so this is false: nothing then
	 * separates a clock running ahead from a capability that is really
	 * about to expire.
	 */
	withinLifetime(): boolean {
		if (this.expiresAt === undefined) return true;
		if (this.lifetimeMs === undefined) return false;
		const now = readClock();
		const sinceReceipt = Math.max(
			0,
			now.monotonic - this.receivedAt.monotonic,
			now.wall - this.receivedAt.wall,
		);
		return this.lifetimeMs - sinceReceipt >= CONTROL_FRAME_MARGIN_MS;
	}
}
