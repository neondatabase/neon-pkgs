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
	type SubscriptionEventSink,
} from "./diagnostics.js";
import type { NoInferCompat } from "./no-infer.js";
import {
	PaginatedSubscription,
	validatePaginationOptions,
} from "./pagination/subscription.js";
import type {
	PaginatedLiveQueryOptions,
	PaginatedLiveQuerySubscription,
} from "./pagination/types.js";
import {
	createParserRegistry,
	type PostgreSQLParserRegistry,
} from "./postgres/parsers.js";
import { QueryRefreshController } from "./query-refresh.js";
import { type SealedLiveQuery, validateSealedQuery } from "./sealed-query.js";
import { type SealedSubset, validateSealedSubset } from "./sealed-subset.js";
import { Subscription } from "./subscription.js";
import type {
	AutoRenewingSubscription,
	AutoRenewOptions,
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	OnDemandLiveQueryOptions,
	OnDemandLiveQuerySubscription,
	RawLiveQueryOptions,
	RawLiveQuerySubscription,
	RealtimeClient,
	RealtimeClientOptions,
	SubsetReadResult,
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
	OnDemandBatchInfo,
	OnDemandLiveQueryChange,
	OnDemandLiveQueryOptions,
	OnDemandLiveQuerySubscription,
	OnDemandLiveQueryUpdate,
	RawLiveQueryOptions,
	RawLiveQueryRow,
	RawLiveQuerySubscription,
	RealtimeClient,
	RealtimeClientOptions,
	RealtimeLogEntry,
	RealtimeLogEvent,
	RealtimeLogger,
	RealtimeLogLevel,
	SubsetReadResult,
	WebSocketFactory,
	WebSocketLike,
} from "./types.js";

interface SubscriptionConnection {
	handle?: ConnectionHandle;
	initialization?: {
		readonly abort: AbortController;
		readonly ready: Promise<void>;
	};
}

class RealtimeClientImpl implements RealtimeClient {
	private readonly coordinator: ConnectionCoordinator;
	private readonly handles = new Map<
		Subscription<unknown>,
		SubscriptionConnection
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

	subscribePaginated<Row, Demand>(
		options: AutoRenewOptions<Row> &
			PaginatedLiveQueryOptions<NoInferCompat<Row>, Demand>,
	): AutoRenewingSubscription<PaginatedLiveQuerySubscription<Row>>;
	subscribePaginated<Row, Demand>(
		query: SealedLiveQuery<Row>,
		options: PaginatedLiveQueryOptions<NoInferCompat<Row>, Demand> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<PaginatedLiveQuerySubscription<Row>>;
	subscribePaginated<Row, Demand>(
		query: SealedLiveQuery<Row>,
		options: PaginatedLiveQueryOptions<NoInferCompat<Row>, Demand>,
	): PaginatedLiveQuerySubscription<Row>;
	subscribePaginated<Row, Demand>(
		queryOrOptions:
			| SealedLiveQuery<Row>
			| (AutoRenewOptions<Row> &
					PaginatedLiveQueryOptions<NoInferCompat<Row>, Demand>),
		options?: PaginatedLiveQueryOptions<NoInferCompat<Row>, Demand>,
	): PaginatedLiveQuerySubscription<Row> {
		const configuration =
			options ??
			(queryOrOptions as AutoRenewOptions<Row> &
				PaginatedLiveQueryOptions<Row, Demand>);
		validatePaginationOptions(configuration);
		const raw = options
			? this.subscribe(queryOrOptions as SealedLiveQuery<Row>, {
					mode: "on-demand",
					sealer: options.sealer,
				})
			: this.subscribe({
					mode: "on-demand",
					sealer: (configuration as AutoRenewOptions<Row>).sealer,
				});
		return new PaginatedSubscription(raw, configuration, this.parsers);
	}

	subscribe<Row>(
		options: AutoRenewOptions<Row> &
			OnDemandLiveQueryOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<OnDemandLiveQuerySubscription<Row>>;
	subscribe<Row>(
		options: AutoRenewOptions<Row> &
			MaterializedLiveQueryOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<MaterializedLiveQuerySubscription<Row>>;
	subscribe<Row>(
		options: AutoRenewOptions<Row> &
			RawLiveQueryOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<Row>>;
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: OnDemandLiveQueryOptions<NoInferCompat<Row>> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<OnDemandLiveQuerySubscription<Row>>;
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: OnDemandLiveQueryOptions<NoInferCompat<Row>>,
	): OnDemandLiveQuerySubscription<Row>;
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
		queryOrOptions:
			| SealedLiveQuery<Row>
			| (AutoRenewOptions<Row> &
					(
						| MaterializedLiveQueryOptions<NoInferCompat<Row>>
						| RawLiveQueryOptions<NoInferCompat<Row>>
						| OnDemandLiveQueryOptions<NoInferCompat<Row>>
					)),
		options?:
			| MaterializedLiveQueryOptions<NoInferCompat<Row>>
			| RawLiveQueryOptions<NoInferCompat<Row>>
			| OnDemandLiveQueryOptions<NoInferCompat<Row>>,
	):
		| MaterializedLiveQuerySubscription<Row>
		| RawLiveQuerySubscription<Row>
		| OnDemandLiveQuerySubscription<Row> {
		if (this.disposed) throw new Error("Realtime client is closed");
		const sealsInitialQuery =
			options === undefined &&
			queryOrOptions !== null &&
			typeof queryOrOptions === "object" &&
			"sealer" in queryOrOptions;
		const query = sealsInitialQuery
			? undefined
			: (queryOrOptions as SealedLiveQuery<Row>);
		if (sealsInitialQuery)
			options = queryOrOptions as AutoRenewOptions<Row>;
		else validateSealedQuery(query as SealedLiveQuery<Row>);
		if (sealsInitialQuery && typeof options?.sealer?.seal !== "function")
			throw new Error("Initial query sealing requires sealer.seal");
		const mode = options?.mode === undefined ? "eager" : options.mode;
		if (mode !== "eager" && mode !== "on-demand")
			throw new Error("Invalid Realtime subscription mode");
		if (
			mode === "on-demand" &&
			(options?.materialize === true ||
				(options &&
					"initialData" in options &&
					options.initialData !== undefined))
		)
			throw new Error(
				"On-demand subscriptions do not support SDK materialization or initialData",
			);
		const materialized = mode === "eager" && options?.materialize !== false;
		const events = this.events.createSubscription();
		const initialData =
			materialized && options && "initialData" in options
				? options.initialData
				: undefined;
		const subscription = new Subscription(
			this,
			query,
			materialized,
			this.parsers,
			initialData,
			events,
			options?.sealer,
			mode,
		);
		registerSubscriptionEvents(subscription, events);
		QueryRefreshController.forSubscription(subscription)?.setSubscription(
			subscription,
		);
		const connection: SubscriptionConnection = {};
		this.handles.set(subscription as Subscription<unknown>, connection);
		if (query) this.attach(subscription, query, events);
		else {
			const seal = options?.sealer?.seal;
			if (!seal)
				throw new Error("Initial query sealing requires sealer.seal");
			const abort = new AbortController();
			const ready = withAbort(
				Promise.resolve().then(() => {
					abort.signal.throwIfAborted();
					return seal({ signal: abort.signal });
				}),
				abort.signal,
			)
				.then((sealedQuery) => {
					abort.signal.throwIfAborted();
					validateSealedQuery(sealedQuery);
					subscription.initializeQuery(sealedQuery);
					this.attach(subscription, sealedQuery, events);
				})
				.catch((cause: unknown) => {
					if (!abort.signal.aborted)
						subscription.fail(
							new ConnectionCoordinatorError(
								"QUERY_SEAL_FAILED",
								false,
								cause instanceof Error
									? cause.message
									: "Initial query sealing failed",
								{ cause },
							),
						);
					throw cause;
				})
				.finally(() => {
					connection.initialization = undefined;
				});
			connection.initialization = { abort, ready };
			subscription.setInitialization(ready);
			void ready.catch(() => {});
		}
		if (mode === "on-demand") {
			const facade: OnDemandLiveQuerySubscription<Row> & {
				autoRenew(): () => void;
			} = Object.freeze({
				getState: subscription.getState,
				getColumns: subscription.getColumns,
				onStateChange: subscription.onStateChange,
				onUpdate: subscription.onDemandUpdate,
				awaitTxId: subscription.awaitTxId,
				renew: subscription.renew,
				unsubscribe: subscription.unsubscribe,
				autoRenew: subscription.autoRenew,
				readSubset: (
					subset: SealedSubset<Row>,
					readOptions?: { readonly signal?: AbortSignal },
				) => this.readSubset(subscription, subset, readOptions?.signal),
			});
			registerSubscriptionEvents(facade, events);
			QueryRefreshController.forSubscription<Row>(
				subscription,
			)?.setSubscription(facade);
			return facade;
		}
		return subscription;
	}

	private attach<Row>(
		subscription: Subscription<Row>,
		query: SealedLiveQuery<Row>,
		events: SubscriptionEventSink,
	): void {
		const handle = this.coordinator.subscribe(
			query,
			{
				events,
				reconciliation: subscription,
				admitted: (columns) => subscription.admit(columns),
				connecting: () => subscription.connecting(),
				queryUnavailable: () => subscription.queryUnavailable(),
				failed: (error) => subscription.fail(error),
			},
			subscription.mode,
		);
		// Admission can invoke listeners that close the client or this subscription.
		if (this.disposed || subscription.closed) {
			handle.unsubscribe();
			subscription.markClosed();
			throw new Error(
				this.disposed
					? "Realtime client is closed"
					: "Live-query subscription is closed",
			);
		}
		const connection = this.handles.get(
			subscription as Subscription<unknown>,
		);
		if (connection) connection.handle = handle;
	}

	private async readSubset<Row>(
		subscription: Subscription<Row>,
		subset: SealedSubset<Row>,
		signal?: AbortSignal,
	): Promise<SubsetReadResult<Row>> {
		validateSealedSubset(subset);
		const pending = this.handles.get(
			subscription as Subscription<unknown>,
		)?.initialization;
		if (pending) await withAbort(pending.ready, signal);
		const state = subscription.getState();
		if (state.status === "error") throw state.error;
		if (state.status === "closed")
			throw new Error("Live-query subscription is closed");
		if (
			subset.parentQueryFingerprint !==
			subscription.currentQuery().queryFingerprint
		)
			throw new Error(
				"Sealed subset belongs to a different parent query",
			);
		if (signal?.aborted) throw signal.reason;
		const handle = this.handles.get(
			subscription as Subscription<unknown>,
		)?.handle;
		if (!handle) throw new Error("Live-query subscription is closed");
		const id = await handle.readSubset(subset, signal);
		return subscription.takeSubsetResult(id);
	}

	async renew<Row>(
		subscription: Subscription<Row>,
		query: SealedLiveQuery<Row>,
		receivedAt?: ClockReading,
	): Promise<void> {
		validateSealedQuery(query);
		const handle = this.handles.get(
			subscription as Subscription<unknown>,
		)?.handle;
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
		const connection = this.handles.get(
			subscription as Subscription<unknown>,
		);
		this.handles.delete(subscription as Subscription<unknown>);
		connection?.initialization?.abort.abort(
			new Error("Live-query subscription is closed"),
		);
		connection?.handle?.unsubscribe();
		subscription.markClosed();
	}

	parserFailed<Row>(subscription: Subscription<Row>, cause: Error): void {
		const handle = this.handles.get(
			subscription as Subscription<unknown>,
		)?.handle;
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

	preconnect(): void {
		if (!this.disposed) this.coordinator.preconnect();
	}

	close(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const [subscription, connection] of this.handles) {
			subscription.markClosed();
			connection.initialization?.abort.abort(
				new Error("Realtime client is closed"),
			);
		}
		this.handles.clear();
		this.coordinator.close();
		this.events.closed();
	}
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		const cleanup = () => signal.removeEventListener("abort", abort);
		promise.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error: unknown) => {
				cleanup();
				reject(error);
			},
		);
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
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
