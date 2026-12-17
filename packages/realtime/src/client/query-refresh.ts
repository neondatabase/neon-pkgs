import {
	CapabilityDeadline,
	type ClockReading,
} from "./capability-lifetime.js";
import type { QueryRefreshEventSink } from "./diagnostics.js";
import { subscriptionEventsFor } from "./diagnostics.js";
import type { NoInferCompat } from "./no-infer.js";
import { type SealedLiveQuery, validateSealedQuery } from "./sealed-query.js";
import type { LiveQueryState, RawLiveQuerySubscription } from "./types.js";

const REFRESH_RETRY_MS = 1_000;

type RefreshSubscription<Row> = Pick<
	RawLiveQuerySubscription<Row>,
	"getState" | "renew"
>;

const subscriptionControllers = new WeakMap<
	object,
	QueryRefreshController<unknown>
>();

interface QueryRefreshControllerOptions<Row> {
	/** Capability from which expiry and query identity are initially read. */
	readonly query?: SealedLiveQuery<Row>;
	/** Callback that obtains a replacement capability for the same query. */
	readonly refreshQuery?: (options?: {
		readonly signal?: AbortSignal;
	}) => Promise<SealedLiveQuery<NoInferCompat<Row>>>;
	/** Renew the underlying subscription with a replacement query. */
	readonly renewSubscription: (
		query: SealedLiveQuery<NoInferCompat<Row>>,
	) => Promise<void>;
	/** Called after the underlying subscription has been renewed successfully. */
	readonly onSubscriptionRenewed?: () => void;
	/** Called when invalid replacement data permanently stops automatic refresh. */
	readonly onRefreshExhausted: (error: unknown) => void;
	/**
	 * Subscription whose diagnostic context receives refresh lifecycle events.
	 * Renewal behavior remains defined by `renewSubscription`, which also
	 * supports integrations that construct the controller before subscribing.
	 * Refreshes stop once this subscription is in error or closed.
	 */
	readonly subscription?: RefreshSubscription<NoInferCompat<Row>>;
}

interface StatefulSubscription {
	getState(): LiveQueryState;
}

/**
 * Schedules capability refreshes for subscriptions and framework integrations.
 *
 * Most applications should use subscription `autoRenew()` or supply
 * `refreshQuery` to their React or TanStack DB integration. This class remains
 * available for existing integrations. It refreshes before expiry, when a
 * third of the capability's lifetime or 10 seconds remain, whichever comes
 * first, and retries across capability expiry or an arbitrarily long transport
 * outage. Refreshes stop once the associated subscription is in error or
 * closed. A successful manual renewal can recover `QUERY_REFRESH_FAILED` and
 * resume scheduling.
 *
 * @typeParam Row - Row produced by the sealed query.
 */
export class QueryRefreshController<Row> {
	private query?: SealedLiveQuery<Row>;
	/** When `query` should be refreshed; absent until initial sealing completes. */
	private deadline?: CapabilityDeadline;
	private refreshQuery?: (options?: {
		readonly signal?: AbortSignal;
	}) => Promise<SealedLiveQuery<Row>>;
	private refreshAbort?: AbortController;
	/** The latest refreshed query and when the call that returned it started. */
	private refreshed?: {
		readonly query: SealedLiveQuery<Row>;
		readonly requestedAt: ClockReading;
	};
	private refreshTimer?: ReturnType<typeof setTimeout>;
	private refreshInFlight = false;
	private refreshStopped = false;
	private active = false;
	private generation = 0;
	private lifecycleGeneration = 0;
	private nextReplacementId = 0;
	private appliedReplacementId = 0;
	private refreshEvents: QueryRefreshEventSink;
	private subscription?: StatefulSubscription;

	constructor(private readonly options: QueryRefreshControllerOptions<Row>) {
		this.query = options.query;
		this.deadline = options.query
			? CapabilityDeadline.of(options.query)
			: undefined;
		this.refreshQuery = options.refreshQuery;
		this.subscription = options.subscription;
		this.refreshEvents = subscriptionEventsFor(
			options.subscription,
		).refresh;
		if (options.subscription) {
			subscriptionControllers.set(
				options.subscription,
				this as QueryRefreshController<unknown>,
			);
		}
	}

	/** @internal Framework owners retain credentials across subscription recreation. */
	static forSubscription<Row>(
		subscription: RefreshSubscription<Row>,
	): QueryRefreshController<Row> | undefined {
		return subscriptionControllers.get(subscription) as
			| QueryRefreshController<Row>
			| undefined;
	}

	/**
	 * @internal When the refresh that returned `query` started, if this
	 * controller obtained it. The SDK times the renewal from then.
	 */
	requestStartOf(query: SealedLiveQuery<Row>): ClockReading | undefined {
		return this.refreshed?.query === query
			? this.refreshed.requestedAt
			: undefined;
	}

	/** Return the capability currently managed by this controller. */
	currentQuery(): SealedLiveQuery<Row> {
		if (!this.query) throw new Error("Live query has not been sealed yet");
		return this.query;
	}

	/** @internal Install the first capability after application-owned sealing. */
	initializeQuery(query: SealedLiveQuery<Row>): void {
		if (this.query) throw new Error("Live query is already initialized");
		this.query = query;
		this.deadline = CapabilityDeadline.of(query);
		this.scheduleRefresh();
	}

	/**
	 * Replace the callback used to obtain a fresh capability.
	 *
	 * Passing `undefined` disables scheduled refreshes without stopping the
	 * controller.
	 */
	setRefreshCallback(
		refreshQuery: (() => Promise<SealedLiveQuery<Row>>) | undefined,
	): void {
		this.refreshQuery = refreshQuery;
		this.clearTimer();
		if (this.active && !this.refreshInFlight && !this.refreshStopped) {
			this.scheduleRefresh();
		}
	}

	/**
	 * Associate the active subscription managed by this controller. Refreshes
	 * stop once it is in error or closed.
	 */
	setSubscription(subscription: RefreshSubscription<Row> | undefined): void {
		this.subscription = subscription;
		this.refreshEvents = subscriptionEventsFor(subscription).refresh;
		if (subscription)
			subscriptionControllers.set(
				subscription,
				this as QueryRefreshController<unknown>,
			);
	}

	/**
	 * Apply a replacement capability immediately and schedule its next refresh.
	 *
	 * @throws If the replacement capability belongs to a different query, or if
	 * applying it to the active subscription fails.
	 */
	async replaceSealedQuery(query: SealedLiveQuery<Row>): Promise<void> {
		this.assertSameQuery(query);
		const deadline = CapabilityDeadline.of(query);
		const generation = this.lifecycleGeneration;
		const replacementId = ++this.nextReplacementId;
		await this.options.renewSubscription(query);
		if (
			generation !== this.lifecycleGeneration ||
			replacementId < this.appliedReplacementId
		)
			return;
		this.appliedReplacementId = replacementId;
		this.query = query;
		this.deadline = deadline;
		this.refreshStopped = false;
		this.options.onSubscriptionRenewed?.();
		this.scheduleRefresh();
	}

	/** Start scheduling refreshes. Calling this more than once has no effect. */
	start(): void {
		if (this.active) return;
		this.active = true;
		this.refreshStopped = false;
		this.scheduleRefresh();
	}

	/** Stop scheduling refreshes and ignore any refresh already in flight. */
	stop(): void {
		this.lifecycleGeneration += 1;
		this.pause();
	}

	/** @internal Pause automatic work without retiring pending manual renewals. */
	pause(): void {
		this.active = false;
		this.generation += 1;
		this.clearTimer();
		this.refreshAbort?.abort();
		this.refreshAbort = undefined;
		this.refreshInFlight = false;
		this.refreshStopped = false;
	}

	private scheduleRefresh(delay?: number): void {
		this.clearTimer();
		const query = this.query;
		const deadline = this.deadline;
		if (
			!this.active ||
			!query ||
			!deadline ||
			!this.refreshQuery ||
			this.refreshStopped
		)
			return;
		const refreshDelay = delay ?? Math.max(0, deadline.refreshDueInMs());
		this.refreshEvents.scheduled(refreshDelay, query.expiresAt);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.refresh();
		}, refreshDelay);
	}

	private async refresh(): Promise<void> {
		const refreshQuery = this.refreshQuery;
		if (
			!this.active ||
			!refreshQuery ||
			this.refreshInFlight ||
			this.refreshStopped
		)
			return;
		if (this.subscriptionEnded()) {
			this.refreshStopped = true;
			return;
		}
		this.refreshInFlight = true;
		const generation = this.generation;
		const abort = new AbortController();
		this.refreshAbort = abort;
		this.refreshEvents.callbackStarted();
		const requestedAt = CapabilityDeadline.requestStarted();
		try {
			const query = await refreshQuery({ signal: abort.signal });
			if (!this.isCurrent(generation)) return;
			if (this.subscriptionEnded()) {
				this.refreshStopped = true;
				return;
			}
			try {
				validateSealedQuery(query);
				this.assertSameQuery(query);
			} catch (error) {
				this.refreshStopped = true;
				this.refreshEvents.stopped(error);
				this.options.onRefreshExhausted(error);
				return;
			}
			this.refreshEvents.callbackSucceeded();

			// Do not let a pending wire renewal prevent the next capability from
			// being obtained. During a long outage, each newer capability supersedes
			// the one still waiting for acceptance.
			this.appliedReplacementId = ++this.nextReplacementId;
			this.query = query;
			this.deadline = CapabilityDeadline.of(query, requestedAt);
			this.refreshed = { query, requestedAt };
			// A short remaining lifetime or clock skew can keep every replacement
			// inside the early-refresh window. Pace successful refreshes too.
			this.scheduleRefresh(
				Math.max(REFRESH_RETRY_MS, this.deadline.refreshDueInMs()),
			);
			void this.renewSubscriptionRecoverably(query, generation);
		} catch (error) {
			if (!this.isCurrent(generation)) return;
			this.refreshEvents.callbackFailed(error);
			if (this.subscriptionEnded()) {
				this.refreshStopped = true;
				return;
			}
			this.scheduleRefresh(REFRESH_RETRY_MS);
		} finally {
			if (generation === this.generation) {
				this.refreshInFlight = false;
				this.refreshAbort = undefined;
			}
		}
	}

	private async renewSubscriptionRecoverably(
		query: SealedLiveQuery<Row>,
		generation: number,
	): Promise<void> {
		try {
			await this.options.renewSubscription(query);
			if (this.isCurrent(generation) && this.query === query)
				this.options.onSubscriptionRenewed?.();
		} catch {
			if (!this.isCurrent(generation) || this.query !== query) return;
			if (this.subscriptionEnded()) {
				// A failed or closed subscription rejects every renewal, so
				// retrying would only keep requesting capabilities.
				this.refreshStopped = true;
				this.clearTimer();
				return;
			}
			this.scheduleRefresh(REFRESH_RETRY_MS);
		}
	}

	private subscriptionEnded(): boolean {
		const status = this.subscription?.getState().status;
		return status === "error" || status === "closed";
	}

	private assertSameQuery(query: SealedLiveQuery<Row>): void {
		if (query.queryFingerprint !== this.currentQuery().queryFingerprint) {
			throw new Error("Live-query renewal must be for the same query");
		}
	}

	private isCurrent(generation: number): boolean {
		return this.active && generation === this.generation;
	}

	private clearTimer(): void {
		if (this.refreshTimer !== undefined) clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
	}
}
