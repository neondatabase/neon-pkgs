import type { RealtimeWrapper } from "../usage-metadata.js";
import type { NoInferCompat } from "./no-infer.js";
import type {
	PaginatedLiveQueryOptions,
	PaginatedLiveQuerySubscription,
} from "./pagination/types.js";
import type { PostgreSQLParsers } from "./postgres/parsers.js";
import type { WireColumn } from "./protocol/messages.js";
import type { SealedLiveQuery } from "./sealed-query.js";
import type { SealedSubset } from "./sealed-subset.js";
import type { NonEmptyArray } from "./sealing.js";

/** Minimal WebSocket contract used by the Realtime client. */
export interface WebSocketLike {
	readonly readyState: number;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(
		type: "message",
		listener: (event: { readonly data: unknown }) => void,
	): void;
	addEventListener(type: "close", listener: () => void): void;
	addEventListener(type: "error", listener: () => void): void;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	/** Immediately destroy the transport when the implementation supports it. */
	terminate?(): void;
}

/** Create a WebSocket-compatible transport for the Realtime client. */
export type WebSocketFactory = (
	url: string,
	protocols: string | string[],
) => WebSocketLike;

/** Client-side diagnostic verbosity. */
export type RealtimeLogLevel = "silent" | "error" | "warn" | "info" | "debug";

type EmittedRealtimeLogLevel = Exclude<RealtimeLogLevel, "silent">;

interface SubscriptionLogMetadata {
	/** Client-local opaque subscription identifier. */
	readonly subscriptionId: string;
}

interface ErrorLogMetadata {
	/** Stable machine-readable error code. */
	readonly code: string;
	/** Whether the reported condition can be retried. */
	readonly retryable: boolean;
	/**
	 * Original error. It may contain details from the proxy or application code
	 * and should be handled according to the application's error-logging policy.
	 */
	readonly error: unknown;
}

/** @internal Type-level catalogue used to derive the public diagnostic union. */
export interface RealtimeLogEventDefinition {
	readonly client_closed: {
		readonly level: "info";
		readonly metadata: object;
	};
	readonly connection_attempt_started: {
		readonly level: "debug";
		readonly metadata: { readonly attempt?: number };
	};
	readonly connection_failed: {
		readonly level: "error";
		readonly metadata: ErrorLogMetadata;
	};
	readonly connection_heartbeat_ping_sent: {
		readonly level: "debug";
		readonly metadata: object;
	};
	readonly connection_heartbeat_pong_received: {
		readonly level: "debug";
		readonly metadata: object;
	};
	readonly connection_heartbeat_timeout: {
		readonly level: "debug";
		readonly metadata: object;
	};
	readonly connection_lost: {
		readonly level: "warn";
		readonly metadata: {
			readonly activeSubscriptionCount: number;
			readonly code?: string;
			readonly retryable?: boolean;
			readonly error?: unknown;
		};
	};
	readonly connection_publication_committed: {
		readonly level: "debug";
		readonly metadata: { readonly bodyCount: number };
	};
	readonly connection_ready: {
		readonly level: "info";
		readonly metadata: { readonly attempt?: number };
	};
	readonly connection_reconnect_exhausted: {
		readonly level: "error";
		readonly metadata: ErrorLogMetadata;
	};
	readonly connection_reconnect_scheduled: {
		readonly level: "debug";
		readonly metadata: {
			readonly attempt: number;
			readonly delayMs: number;
		};
	};
	readonly connection_recovered: {
		readonly level: "info";
		readonly metadata: {
			readonly attempt?: number;
			readonly durationMs: number;
		};
	};
	readonly connection_stable: {
		readonly level: "debug";
		readonly metadata: object;
	};
	readonly query_expired: {
		readonly level: "warn";
		readonly metadata: SubscriptionLogMetadata & ErrorLogMetadata;
	};
	readonly query_refresh_callback_failed: {
		readonly level: "warn";
		readonly metadata: SubscriptionLogMetadata & {
			readonly error: unknown;
		};
	};
	readonly query_refresh_callback_started: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly query_refresh_callback_succeeded: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly query_refresh_scheduled: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata & {
			readonly delayMs: number;
			readonly expiresAt: number;
		};
	};
	readonly query_refresh_stopped: {
		readonly level: "error";
		readonly metadata: SubscriptionLogMetadata & {
			readonly error: unknown;
		};
	};
	readonly subscription_admitted: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_failed: {
		readonly level: "error";
		readonly metadata: SubscriptionLogMetadata & ErrorLogMetadata;
	};
	readonly subscription_listener_failed: {
		readonly level: "warn";
		readonly metadata: SubscriptionLogMetadata & {
			readonly error: unknown;
		};
	};
	readonly subscription_live: {
		readonly level: "info";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_renewal_failed: {
		readonly level: "warn";
		readonly metadata: SubscriptionLogMetadata & {
			readonly error: unknown;
		};
	};
	readonly subscription_renewal_started: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_renewed: {
		readonly level: "info";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_reset_required: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_resubscribed_before_expiry: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_retry_scheduled: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata & {
			readonly code: string;
			readonly attempt: number;
			readonly delayMs: number;
		};
	};
	readonly subscription_row_decoding_failed: {
		readonly level: "error";
		readonly metadata: SubscriptionLogMetadata & ErrorLogMetadata;
	};
	readonly subscription_baseline_sync_completed: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata & {
			readonly batchCount: number;
		};
	};
	readonly subscription_baseline_sync_started: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_started: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
	readonly subscription_state_changed: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata & {
			readonly fromStatus: LiveQueryState["status"];
			readonly toStatus: LiveQueryState["status"];
		};
	};
	readonly subscription_unsubscribed: {
		readonly level: "debug";
		readonly metadata: SubscriptionLogMetadata;
	};
}

/** Stable name for one client diagnostic event. */
export type RealtimeLogEvent = keyof RealtimeLogEventDefinition;

type RealtimeLogEntryFor<Event extends RealtimeLogEvent> = Readonly<
	{
		/** Severity used for level filtering and the default console method. */
		level: RealtimeLogEventDefinition[Event]["level"] &
			EmittedRealtimeLogLevel;
		/** Stable machine-readable event name. */
		event: Event;
		/** Human-readable event summary; use `event` for program logic. */
		message: string;
		/** Unix timestamp in milliseconds at which the event was emitted. */
		timestamp: number;
	} & RealtimeLogEventDefinition[Event]["metadata"]
>;

/**
 * Structured client diagnostic passed to a configured logger.
 *
 * Narrowing on `event` also narrows the metadata available on the entry.
 */
export type RealtimeLogEntry = {
	[Event in RealtimeLogEvent]: RealtimeLogEntryFor<Event>;
}[RealtimeLogEvent];

/** Receives structured Realtime client diagnostics. */
export type RealtimeLogger = (entry: RealtimeLogEntry) => void;

/** An error reported by a live-query subscription. */
export interface LiveQueryError extends Error {
	/** Stable machine-readable error code. */
	readonly code: string;
	/** PostgreSQL SQLSTATE supplied for an authenticated debug query failure. */
	readonly sqlState?: string;
	/** Whether reconnecting or obtaining a fresh sealed query may recover it. */
	readonly retryable: boolean;
}

/** Atomic lifecycle state for a live-query subscription. */
export type LiveQueryState =
	| {
			/**
			 * Current non-error lifecycle status.
			 *
			 * `connecting` means the subscription is actively synchronizing,
			 * including initial connection and reconnect attempts. `stale` means
			 * the capability has expired and the subscription is waiting for a
			 * replacement.
			 */
			readonly status: "connecting" | "live" | "stale" | "closed";
			/** Non-error states never carry an error. */
			readonly error: undefined;
	  }
	| {
			/** Indicates that automatic recovery has stopped. */
			readonly status: "error";
			/** Failure that caused the error state. */
			readonly error: LiveQueryError;
	  };

/**
 * Materialized query rows paired with their atomic lifecycle state.
 *
 * @typeParam Row - Row produced by the subscribed query.
 */
export type LiveQuerySnapshot<Row> = LiveQueryState & {
	/** Current rows, or `undefined` before the first result when not preloaded. */
	readonly data: readonly Row[] | undefined;
};

/** Metadata for one atomically published batch of PostgreSQL transactions. */
export interface LiveQueryBatchInfo {
	/** Exact PostgreSQL transaction IDs represented as decimal strings. */
	readonly txids: readonly string[];
}

/**
 * A row in a complete raw result, paired with its opaque Realtime identity.
 *
 * @typeParam Row - Row produced by the subscribed query.
 */
export interface RawLiveQueryRow<Row> {
	/** Opaque identity invalidated by the next complete `rows` update. */
	readonly rowId: string;
	/** Decoded query row. */
	readonly row: Row;
}

/**
 * A row upsert, removal, or sequential move in an atomic publication batch.
 *
 * @typeParam Row - Row produced by the subscribed query.
 */
export type LiveQueryChange<Row> =
	| {
			/** Insert or replace the complete row at this opaque identity. */
			readonly type: "upsert";
			/** Opaque identity invalidated by the next complete `rows` update. */
			readonly rowId: string;
			/** Complete row after the insert or update. */
			readonly row: Row;
	  }
	| {
			/** Remove the row at this opaque identity. */
			readonly type: "remove";
			/** Opaque identity invalidated by the next complete `rows` update. */
			readonly rowId: string;
	  }
	| {
			/** Splice this row immediately after its predecessor, or at the head. */
			readonly type: "move";
			/** Existing row in the result after applying the batch's contents. */
			readonly rowId: string;
			/** Existing predecessor; null places the row at the head. */
			readonly afterRowId: string | null;
	  };

/**
 * One authoritative raw query-result update.
 *
 * `rows` replaces the complete preceding result and invalidates its row-ID
 * namespace. `changes` applies incrementally to the current result.
 *
 * @typeParam Row - Row produced by the subscribed query.
 */
export type RawLiveQueryUpdate<Row> =
	| {
			/** Complete authoritative query rows. */
			readonly type: "rows";
			/** Rows replacing the preceding result. */
			readonly rows: readonly RawLiveQueryRow<Row>[];
	  }
	| {
			/** Incremental changes from one atomic publication. */
			readonly type: "changes";
			/** Row changes to apply to the current result. */
			readonly changes: readonly LiveQueryChange<Row>[];
			/** PostgreSQL transactions represented by the publication. */
			readonly batch: LiveQueryBatchInfo;
	  };

/** Keyed content changes for an incomplete, application-owned result. */
export type OnDemandLiveQueryChange<Row> = Exclude<
	LiveQueryChange<Row>,
	{ readonly type: "move" }
>;

/** A stream publication or an additive, reconciled subset result. */
export type OnDemandBatchInfo = LiveQueryBatchInfo &
	(
		| { readonly source: "stream" }
		| { readonly source: "subset"; readonly subsetId: string }
	);

/** On-demand subscriptions never emit complete replacement rows or moves. */
export type OnDemandLiveQueryUpdate<Row> =
	| {
			readonly type: "changes";
			readonly changes: readonly OnDemandLiveQueryChange<Row>[];
			readonly batch: OnDemandBatchInfo;
	  }
	| { readonly type: "reset" };

/** Summary of the original ordered rows, captured before live replay. */
export interface SubsetReadResult<Row> {
	readonly subsetId: string;
	readonly snapshot: {
		readonly rowCount: number;
		readonly lastRow: Row | null;
	};
}

/** A changes-only subscription whose consumer owns its loaded rows. */
export interface OnDemandLiveQuerySubscription<Row>
	extends Omit<RawLiveQuerySubscription<Row>, "onUpdate"> {
	onUpdate(
		listener: (update: OnDemandLiveQueryUpdate<Row>) => void,
	): () => void;
	/** Resolve after additive delivery; asynchronous listener work is not awaited. */
	readSubset(
		subset: SealedSubset<Row>,
		options?: { readonly signal?: AbortSignal },
	): Promise<SubsetReadResult<Row>>;
}

/** On-demand always uses application-owned materialization. */
export interface OnDemandLiveQueryOptions<Row = never> {
	readonly mode: "on-demand";
	readonly materialize?: false;
	readonly initialData?: never;
	readonly sealer?: QuerySealer<Row>;
}

/** Options for the default materialized subscription. */
export interface MaterializedLiveQueryOptions<Row> {
	/** Eager is the default and loads a complete initial result. */
	readonly mode?: "eager";
	/** Application callback used when automatic renewal is enabled. */
	readonly sealer?: QuerySealer<Row>;
	/** Select materialization; omitted and `true` are equivalent. */
	readonly materialize?: true;
	/**
	 * Preloaded rows exposed while connecting to the authoritative result.
	 * Supply decoded rows matching the live result, restoring any values changed
	 * by transport serialization (for example, JSON date strings) beforehand.
	 */
	readonly initialData?: readonly Row[];
}

/** Options for a raw, non-materializing subscription. */
export interface RawLiveQueryOptions<Row = never> {
	readonly mode?: "eager";
	/** Application callback used when automatic renewal is enabled. */
	readonly sealer?: QuerySealer<Row>;
	/** Disable SDK materialization and consume raw result updates directly. */
	readonly materialize: false;
}

/** Application-owned transport for obtaining initial and replacement sealed queries. */
export interface QuerySealer<Row, Demand = never> {
	/** Obtain authorization for the same exact query; the SDK schedules retries. */
	readonly seal?: (options?: {
		readonly signal?: AbortSignal;
	}) => Promise<SealedLiveQuery<Row>>;
	/** Obtain one or more subset grants using an application-defined demand. */
	readonly sealSubset?: (options: {
		readonly demand: Demand;
		readonly signal?: AbortSignal;
	}) => Promise<NonEmptyArray<SealedSubset<Row>>>;
}

/** Parent sealing required for initial sealing or optional automatic renewal. */
export interface AutoRenewOptions<Row> {
	readonly sealer: QuerySealer<Row> & {
		readonly seal: NonNullable<QuerySealer<Row>["seal"]>;
	};
}

/** A subscription configured with a parent-sealing callback. */
export type AutoRenewingSubscription<Subscription> = Subscription & {
	/**
	 * Start automatic renewal shortly before expiry. Repeated calls share one
	 * scheduler. The returned function stops that run; unsubscribe stops it too.
	 */
	autoRenew(): () => void;
};

/**
 * A live-query subscription that exposes ordered raw result updates.
 *
 * @typeParam Row - Row produced by the subscribed query.
 */
/** Metadata for one exposed result field; this is not a database schema. */
export type LiveQueryColumn = Readonly<WireColumn>;

export interface RawLiveQuerySubscription<Row> {
	/**
	 * Result columns for the current admission, including aliases/computed outputs.
	 * Undefined before admission, during reconnect/expired-query re-admission,
	 * and after closure/failure. A reset within the same admission retains them.
	 * No rows or extra schema request are needed. Available by the live transition.
	 */
	getColumns(): readonly LiveQueryColumn[] | undefined;
	/** Return the complete current lifecycle state. */
	getState(): LiveQueryState;
	/**
	 * Observe complete-row replacements and incremental changes through one
	 * ordered update stream. Every affected materialized subscription has
	 * already applied an update before its listener runs.
	 *
	 * @returns A function that removes this listener.
	 */
	onUpdate(listener: (update: RawLiveQueryUpdate<Row>) => void): () => void;
	/**
	 * Observe lifecycle transitions.
	 *
	 * @returns A function that removes this listener.
	 */
	onStateChange(listener: (state: LiveQueryState) => void): () => void;
	/**
	 * Wait until this subscription has applied a PostgreSQL transaction.
	 *
	 * Recently applied transaction IDs are retained so this also succeeds when
	 * the batch arrives before the caller receives the mutation response.
	 *
	 * @remarks
	 * This does not determine whether a transaction committed, so pass only IDs
	 * from transactions known to have committed.
	 *
	 * @param txid - PostgreSQL transaction ID as a decimal string.
	 * @param timeout - Optional maximum wait in milliseconds. By default the
	 * promise remains pending until the transaction arrives, the subscription
	 * fails, or the subscription closes.
	 * @throws If the timeout elapses, the transaction ID is invalid, or the
	 * subscription fails or closes before applying the transaction.
	 */
	awaitTxId(txid: string, timeout?: number): Promise<void>;
	/**
	 * Renew this logical subscription with a capability for the same exact query.
	 * If the preceding subscription has expired, the client creates a new
	 * wire subscription while preserving this object, its listeners, and any
	 * retained rows. The replacement then produces a new authoritative result.
	 *
	 * @returns A promise that resolves after the proxy accepts the replacement.
	 * Calling this while `stale` moves the subscription to `connecting`; a
	 * subsequent authoritative result returns it to `live`.
	 * @throws If the replacement query fingerprint differs or renewal is rejected.
	 */
	renew(query: SealedLiveQuery<Row>): Promise<void>;
	/** Permanently close this subscription and remove its listeners. */
	unsubscribe(): void;
}

/**
 * A live-query subscription that also retains and publishes the current rows.
 *
 * @typeParam Row - Row produced by the subscribed query.
 */
export interface MaterializedLiveQuerySubscription<Row>
	extends RawLiveQuerySubscription<Row> {
	/** Return the current rows and lifecycle state atomically. */
	getSnapshot(): LiveQuerySnapshot<Row>;
	/**
	 * Wait until the materialized rows satisfy a predicate.
	 *
	 * The current snapshot is inspected before waiting for later changes, so
	 * this also succeeds when matching rows arrived before the call.
	 *
	 * @param matches - Predicate evaluated against each complete row snapshot.
	 * @param timeout - Optional maximum wait in milliseconds. By default the
	 * promise remains pending until the rows match or the subscription closes.
	 * @throws If a supplied timeout elapses, the predicate throws, or the
	 * subscription closes or enters a terminal error before the rows match.
	 */
	awaitRows(
		matches: (rows: readonly Row[]) => boolean,
		timeout?: number,
	): Promise<void>;
	/**
	 * Observe row or lifecycle changes as complete snapshots.
	 * The listener runs after complete-row replacements, incremental changes,
	 * and state transitions.
	 *
	 * @returns A function that removes this listener.
	 */
	onChange(listener: (snapshot: LiveQuerySnapshot<Row>) => void): () => void;
}

/** Configuration for a reusable Realtime browser client. */
export interface RealtimeClientOptions {
	/** Optional integration identity for usage telemetry. Unsupported values are ignored. */
	readonly wrapper?: RealtimeWrapper;
	/**
	 * Realtime endpoint URL, such as `NEON_REALTIME_URL`. Accepts `https:` and
	 * `wss:`; the client opens an `https:` URL as `wss:`. Use `http:` or `ws:`
	 * only for local development.
	 */
	readonly url: string;
	/**
	 * Override how the client creates its WebSocket.
	 *
	 * This is primarily useful in runtimes such as React Native, whose
	 * WebSocket constructor accepts platform-specific connection options. In
	 * browsers, omit this option to use the built-in WebSocket constructor.
	 */
	readonly webSocketFactory?: WebSocketFactory;
	/**
	 * PostgreSQL result parsers keyed by type OID.
	 *
	 * These entries override {@link nodePostgresParsers}. The client snapshots
	 * the object when it is created, so later mutations have no effect.
	 */
	readonly parsers?: PostgreSQLParsers;
	/**
	 * Minimum client diagnostic level. The default, `silent`, emits no
	 * structured diagnostics. Server-issued client warnings are always written
	 * to `console.error` independently of this setting.
	 * When enabled without {@link logger}, entries are written to `console`.
	 */
	readonly logLevel?: RealtimeLogLevel;
	/**
	 * Structured diagnostic sink. It is called only for events enabled by
	 * {@link logLevel}; exceptions from the sink are ignored. Server-issued
	 * client warnings do not use this sink.
	 */
	readonly logger?: RealtimeLogger;
}

/** A client that multiplexes independently disposable subscriptions. */
export interface RealtimeClient {
	/** Seal the parent automatically and load pages on request; return immediately. */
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
	/** Seal and start an on-demand subscription; return immediately while connecting. */
	subscribe<Row>(
		options: AutoRenewOptions<Row> &
			OnDemandLiveQueryOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<OnDemandLiveQuerySubscription<Row>>;
	/** Seal and start a materialized subscription, optionally with preloaded rows. */
	subscribe<Row>(
		options: AutoRenewOptions<Row> &
			MaterializedLiveQueryOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<MaterializedLiveQuerySubscription<Row>>;
	/** Seal and start a raw subscription without retaining rows in the SDK. */
	subscribe<Row>(
		options: AutoRenewOptions<Row> &
			RawLiveQueryOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<Row>>;
	/** Start an on-demand subscription with automatic parent renewal available. */
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: OnDemandLiveQueryOptions<NoInferCompat<Row>> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<OnDemandLiveQuerySubscription<Row>>;
	/** Subscribe to changes without downloading the parent result. */
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: OnDemandLiveQueryOptions<NoInferCompat<Row>>,
	): OnDemandLiveQuerySubscription<Row>;
	/** Start a materialized subscription with optional automatic renewal. */
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: MaterializedLiveQueryOptions<NoInferCompat<Row>> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<MaterializedLiveQuerySubscription<Row>>;
	/**
	 * Start a materialized subscription, optionally with preloaded rows.
	 *
	 * @typeParam Row - Row inferred from the query.
	 * @param query - Short-lived capability returned by the application
	 * backend.
	 * @param options - Materialization and optional preloaded-row settings.
	 * @returns An independently disposable materialized subscription.
	 * @throws If the query is malformed or the client is closed.
	 */
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options?: MaterializedLiveQueryOptions<NoInferCompat<Row>>,
	): MaterializedLiveQuerySubscription<Row>;
	/** Start a raw subscription with optional automatic renewal. */
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: RawLiveQueryOptions<NoInferCompat<Row>> &
			AutoRenewOptions<NoInferCompat<Row>>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<Row>>;
	/**
	 * Start a raw subscription without retaining query rows in the SDK.
	 *
	 * @typeParam Row - Row inferred from the query.
	 * @param query - Short-lived capability returned by the application
	 * backend.
	 * @param options - Set `materialize` to `false` to consume raw events.
	 * @returns An independently disposable raw subscription.
	 * @throws If the query is malformed or the client is closed.
	 */
	subscribe<Row>(
		query: SealedLiveQuery<Row>,
		options: RawLiveQueryOptions<NoInferCompat<Row>>,
	): RawLiveQuerySubscription<Row>;
	/**
	 * Open the WebSocket now instead of at the first subscription, so the
	 * handshake overlaps the request that seals the first query. The socket
	 * closes again if nothing subscribes within 15 seconds, and a socket that
	 * fails before then isn't retried until a subscription starts. Does
	 * nothing while a subscription is active or after `close()`.
	 */
	preconnect(): void;
	/** Permanently close all subscriptions and the underlying WebSocket. */
	close(): void;
}
