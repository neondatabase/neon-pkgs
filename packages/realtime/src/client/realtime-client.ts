import type { ClockReading } from "./capability-lifetime.js";
import {
	ConnectionCoordinator,
	ConnectionCoordinatorError,
	type ConnectionHandle,
} from "./connection/coordinator.js";
import {
	type ClientEventSink,
	createClientEventSink,
	registerSubscriptionEvents,
} from "./diagnostics.js";
import type { NoInferCompat } from "./no-infer.js";
import {
	createParserRegistry,
	type PostgreSQLParserRegistry,
} from "./postgres/parsers.js";
import { QueryRefreshController } from "./query-refresh.js";
import { type SealedLiveQuery, validateSealedQuery } from "./sealed-query.js";
import { Subscription } from "./subscription.js";
import type {
	AutoRenewingSubscription,
	AutoRenewOptions,
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	RawLiveQueryOptions,
	RawLiveQuerySubscription,
	RealtimeClient,
	RealtimeClientOptions,
	WebSocketFactory,
} from "./types.js";

export type {
	LiveQueryBatchInfo,
	LiveQueryChange,
	LiveQueryError,
	LiveQuerySnapshot,
	LiveQueryState,
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	RawLiveQueryOptions,
	RawLiveQueryRow,
	RawLiveQuerySubscription,
	RealtimeClient,
	RealtimeClientOptions,
	RealtimeLogEntry,
	RealtimeLogEvent,
	RealtimeLogger,
	RealtimeLogLevel,
	WebSocketFactory,
	WebSocketLike,
} from "./types.js";

class RealtimeClientImpl implements RealtimeClient {
	private readonly coordinator: ConnectionCoordinator;
	private readonly handles = new Map<
		Subscription<unknown>,
		ConnectionHandle
	>();
	private disposed = false;
	private readonly parsers: PostgreSQLParserRegistry;
	private readonly events: ClientEventSink;

	constructor(options: RealtimeClientOptions) {
		this.events = createClientEventSink(options);
		this.coordinator = new ConnectionCoordinator({
			url: options.url,
			wrapper: options.wrapper,
			events: this.events,
			webSocketFactory: options.webSocketFactory,
		});
		this.parsers = createParserRegistry(options.parsers);
	}

	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: MaterializedLiveQueryOptions<NoInferCompat<Row>> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<MaterializedLiveQuerySubscription<Row>>;
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options?: MaterializedLiveQueryOptions<NoInferCompat<Row>>,
	): MaterializedLiveQuerySubscription<Row>;
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: RawLiveQueryOptions<NoInferCompat<Row>> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<Row>>;
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: RawLiveQueryOptions<NoInferCompat<Row>>,
	): RawLiveQuerySubscription<Row>;
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options?:
			| MaterializedLiveQueryOptions<NoInferCompat<Row>>
			| RawLiveQueryOptions<NoInferCompat<Row>>,
	): MaterializedLiveQuerySubscription<Row> | RawLiveQuerySubscription<Row> {
		if (this.disposed) throw new Error("Realtime client is closed");
		validateSealedQuery(query);
		const materialized = options?.materialize !== false;
		const events = this.events.createSubscription();
		const initialData = materialized
			? (options as MaterializedLiveQueryOptions<Row> | undefined)
					?.initialData
			: undefined;
		const subscription = new Subscription(
			this,
			query,
			materialized,
			this.parsers,
			initialData,
			events,
			options?.sealer,
		);
		registerSubscriptionEvents(subscription, events);
		QueryRefreshController.forSubscription(subscription)?.setSubscription(
			subscription,
		);
		const handle = this.coordinator.subscribe(query, {
			events,
			reconciliation: subscription,
			admitted: (columns) => subscription.admit(columns),
			connecting: () => subscription.connecting(),
			queryUnavailable: () => subscription.queryUnavailable(),
			failed: (error) => subscription.fail(error),
		});
		// Subscribing can run other subscriptions' callbacks synchronously, for
		// example when it retires a socket that stopped being open, and one of
		// them may close this client. close() couldn't see this subscription.
		if (this.disposed) {
			handle.unsubscribe();
			subscription.markClosed();
			throw new Error("Realtime client is closed");
		}
		this.handles.set(subscription as Subscription<unknown>, handle);
		return subscription;
	}

	async renew<Row>(
		subscription: Subscription<Row>,
		query: SealedLiveQuery<Row>,
		receivedAt?: ClockReading,
	): Promise<void> {
		validateSealedQuery(query);
		const handle = this.handles.get(subscription as Subscription<unknown>);
		if (!handle) throw new Error("Live-query subscription is closed");
		try {
			await handle.renew(query, receivedAt);
			subscription.replaceSealedQuery(query);
		} catch (error) {
			const state = subscription.getState();
			if (
				state.status !== "closed" &&
				(!(error instanceof ConnectionCoordinatorError) ||
					error.retryable)
			) {
				subscription.renewalFailed(error);
			}
			throw error;
		}
	}

	unsubscribe<Row>(subscription: Subscription<Row>): void {
		const handle = this.handles.get(subscription as Subscription<unknown>);
		if (!handle) return;
		this.handles.delete(subscription as Subscription<unknown>);
		handle.unsubscribe();
		subscription.markClosed();
	}

	parserFailed<Row>(subscription: Subscription<Row>, cause: Error): void {
		const handle = this.handles.get(subscription as Subscription<unknown>);
		if (!handle) return;
		handle.fail(
			new ConnectionCoordinatorError(
				"parser_error",
				false,
				cause.message,
				{ cause: cause.cause },
			),
		);
	}

	close(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const subscription of this.handles.keys())
			subscription.markClosed();
		this.handles.clear();
		this.coordinator.close();
		this.events.closed();
	}
}

/**
 * Create a reusable client that lazily opens and multiplexes a Realtime
 * WebSocket connection that is bound by its first accepted query capability.
 *
 * The connection carries no user session credential; each subscription sends
 * its own short-lived sealed query. Idle connections are heartbeat-probed,
 * and recoverable disconnects retry with capped jittered backoff until the
 * connection recovers or the client is closed.
 *
 * @param options - Browser client configuration, including the Realtime
 * endpoint URL.
 * @returns A client that opens its connection when the first query subscribes.
 */
export function createRealtimeClient(
	options: RealtimeClientOptions,
): RealtimeClient {
	return new RealtimeClientImpl(options);
}

/** @internal Node direct subscriptions supply a terminable WebSocket. */
export function createRealtimeClientInternal(
	options: RealtimeClientOptions & {
		readonly webSocketFactory: WebSocketFactory;
	},
): RealtimeClient {
	return new RealtimeClientImpl(options);
}
