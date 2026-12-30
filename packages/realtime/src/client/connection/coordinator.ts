import { clientMetadata, type RealtimeWrapper } from "../../usage-metadata.js";
import {
	CapabilityDeadline,
	type CapabilityTiming,
	type ClockReading,
} from "../capability-lifetime.js";
import {
	type ClientEventSink,
	SILENT_CLIENT_EVENTS,
	type SubscriptionEventSink,
} from "../diagnostics.js";
import type { ParsedMvccSnapshot } from "../mvcc.js";
import {
	decodeServerFrame,
	encodeClientMessage,
	ProtocolError,
	REALTIME_SUBPROTOCOL,
} from "../protocol/index.js";
import type { ServerMessage, WireColumn } from "../protocol/messages.js";
import { PublicLiveQueryError } from "../query-error.js";
import {
	BaselineSyncPublicationReconciler,
	type ReconciliationEventSink,
	type ReconciliationTarget,
} from "../reconciliation/reconciler.js";
import type { WebSocketFactory, WebSocketLike } from "../types.js";
import { ConnectionHeartbeat, type HeartbeatOptions } from "./heartbeat.js";
import {
	type ReconnectAttempt,
	ReconnectBackoff,
	type ReconnectOptions,
	type ReconnectTimer,
} from "./reconnect.js";
import { SubscriptionRecovery } from "./subscription-recovery.js";
import {
	type ConnectionSealedSubset,
	SubsetRequests,
} from "./subset-requests.js";
import { setDeadlineTimer } from "./timer.js";

const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const SOCKET_CLOSING = 2;
const SOCKET_CLOSED = 3;
const SOCKET_CLOSE_GRACE_MS = 1_000;
/** How long a socket opened by `preconnect()` waits for a subscription. */
export const PRECONNECT_IDLE_MS = 15_000;
const NORMAL_CLOSE = 1_000;
const APPLICATION_CLOSE = 4_000;

export interface ConnectionSealedQuery extends CapabilityTiming {
	readonly capability: string;
}

export interface ConnectionCallbacks {
	readonly events?: SubscriptionEventSink;
	readonly reconciliation: ReconciliationTarget;
	admitted(columns: readonly WireColumn[]): void;
	connecting(): void;
	queryUnavailable(): void;
	failed(error: ConnectionCoordinatorError): void;
}

export interface ConnectionCoordinatorOptions {
	readonly wrapper?: RealtimeWrapper;
	readonly url: string;
	readonly webSocketFactory?: WebSocketFactory;
	readonly reconnect?: boolean | ReconnectOptions;
	readonly heartbeat?: boolean | HeartbeatOptions;
	readonly events?: ClientEventSink;
}

export interface ConnectionHandle {
	readSubset(
		subset: ConnectionSealedSubset,
		signal?: AbortSignal,
	): Promise<string>;
	/**
	 * `receivedAt` is when the request that obtained `query` started, if the
	 * caller knows it. It keeps a slow refresh from making the capability look
	 * younger than it is; see `CapabilityDeadline.of`.
	 */
	renew(
		query: ConnectionSealedQuery,
		receivedAt?: ClockReading,
	): Promise<void>;
	fail(error: ConnectionCoordinatorError): void;
	unsubscribe(): void;
}

interface ConnectionCoordinatorErrorOptions extends ErrorOptions {
	readonly sqlState?: string;
}

export class ConnectionCoordinatorError extends Error {
	readonly sqlState?: string;

	constructor(
		readonly code: string,
		readonly retryable: boolean,
		message: string,
		options?: ConnectionCoordinatorErrorOptions,
	) {
		super(message, options);
		this.name = "ConnectionCoordinatorError";
		this.sqlState = options?.sqlState;
	}
}

interface Renewal {
	readonly query: ConnectionSealedQuery;
	readonly deadline: CapabilityDeadline;
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
}

type ManagedSubscriptionState =
	| "active"
	| "awaiting_query"
	| "failed"
	| "closed";

/** One subscribe request, kept until its reply arrives. */
interface PendingRequest {
	readonly subscription: ManagedSubscription;
	/** Expiry of the capability the request carries. */
	readonly deadline: CapabilityDeadline;
}

class ManagedSubscription {
	state: ManagedSubscriptionState = "active";
	requestId?: string;
	requestedCapability?: string;
	acceptedCapability?: string;
	/**
	 * Expiry of the capability Realtime holds for `liveId`. Without it, the
	 * live ID is not addressed with `renew` or `unsubscribe`.
	 */
	acceptedDeadline?: CapabilityDeadline;
	liveId?: string;
	renewing?: Renewal;
	queuedRenewals: Renewal[] = [];
	subsets?: SubsetRequests;
	/** An early resubscribe waits for the current delivery to finish. */
	resubscribeDeferred = false;

	constructor(
		public query: ConnectionSealedQuery,
		public queryDeadline: CapabilityDeadline,
		readonly callbacks: ConnectionCallbacks,
		readonly events: SubscriptionEventSink,
		readonly recovery: SubscriptionRecovery,
		readonly mode: "eager" | "on-demand",
	) {}

	/** Forget a detached wire attempt, preserving renewals for re-admission. */
	resetWire(): void {
		this.subsets?.invalidate();
		this.recovery.interrupted();
		this.requestId = undefined;
		this.requestedCapability = undefined;
		this.acceptedCapability = undefined;
		this.acceptedDeadline = undefined;
		this.liveId = undefined;
		if (this.renewing) {
			this.queuedRenewals.unshift(this.renewing);
			this.renewing = undefined;
		}
	}
}

/** Owns one multiplexed WebSocket and request/live-ID admission routing. */
export class ConnectionCoordinator {
	// All logical subscriptions until they are unsubscribed or the client closes,
	// including subscriptions awaiting a replacement query or in a failed state.
	private readonly managedSubscriptions = new Set<ManagedSubscription>();
	// The managed subset participating in the wire lifecycle. Subscriptions
	// awaiting replacement query, failed, or closed are excluded.
	private readonly activeSubscriptions = new Set<ManagedSubscription>();
	private readonly pendingRequests = new Map<string, PendingRequest>();
	private readonly liveSubscriptions = new Map<string, ManagedSubscription>();
	private readonly detachingLiveIds = new Set<string>();
	// Live IDs left for Realtime to end at expiry, because a renew or
	// unsubscribe naming them might arrive after it has forgotten them. Their
	// frames are ignored until their subscription_error arrives. The value is
	// the deadline of a renewal still in flight for the live ID: if Realtime
	// accepts it, the live ID lives on with that capability and is unsubscribed.
	private readonly expiringLiveIds = new Map<
		string,
		CapabilityDeadline | undefined
	>();
	// `renew` and `unsubscribe` frames sent on this socket that Realtime has
	// not answered yet, per live ID. Only these can explain a server-reported
	// `protocol_error` as a late frame; see `connectionError()`.
	private readonly unansweredControlFrames = new Map<string, number>();
	// Above zero while the reconciler delivers results to subscriptions, whose
	// listeners may call `renew()`.
	private delivering = 0;
	private readonly reconciler: BaselineSyncPublicationReconciler;
	private readonly webSocketFactory: WebSocketFactory;
	private readonly metadata: string;
	private readonly reconnect?: ReconnectBackoff;
	private readonly heartbeat?: ConnectionHeartbeat;
	private readonly events: ClientEventSink;
	private socket?: WebSocketLike;
	/** Closes a socket that `preconnect()` opened if nothing subscribes. */
	private preconnectTimer?: ReturnType<typeof setTimeout>;
	private reconnectTimer?: ReconnectTimer;
	private reconnectDeadlineTimer?: ReconnectTimer;
	private stabilityTimer?: ReconnectTimer;
	private reconnectGeneration = 0;
	private reconnectEpisodeGeneration = 0;
	/**
	 * A server-reported `protocol_error` already used its one reconnect.
	 * Cleared when Realtime answers a `renew` or `unsubscribe` after it, or the
	 * reconnect episode ends.
	 */
	private serverProtocolRetryUsed = false;
	private readonly reportedClientWarnings = new Set<string>();
	private requestId = 0n;
	private subsetId = 0n;
	private ready = false;
	private disposed = false;
	/** True while disconnected() notifies subscriptions; connect() waits. */
	private disconnecting = false;
	private terminalConnection?: ConnectionCoordinatorError;
	private pendingConnectionError?: ConnectionCoordinatorError;

	constructor(private readonly options: ConnectionCoordinatorOptions) {
		if (!options.url) throw new Error("Realtime requires a WebSocket URL");
		this.metadata = clientMetadata(options.wrapper);
		this.events = options.events ?? SILENT_CLIENT_EVENTS;
		this.reconciler = new BaselineSyncPublicationReconciler(
			this.events === SILENT_CLIENT_EVENTS
				? undefined
				: this.reconciliationEvents(),
		);
		this.webSocketFactory =
			options.webSocketFactory ?? defaultWebSocketFactory;
		if (options.reconnect !== false) {
			const reconnectOptions =
				options.reconnect === true || options.reconnect === undefined
					? {}
					: options.reconnect;
			this.reconnect = new ReconnectBackoff(reconnectOptions);
		}
		if (options.heartbeat !== false) {
			const heartbeatOptions =
				options.heartbeat === true || options.heartbeat === undefined
					? {}
					: options.heartbeat;
			this.heartbeat = new ConnectionHeartbeat(heartbeatOptions, {
				sendPing: (token) => {
					if (this.send({ type: "ping", token })) {
						this.events.connection.heartbeatPingSent();
					}
				},
				timedOut: () => {
					this.events.connection.heartbeatTimedOut();
					this.pendingConnectionError =
						new ConnectionCoordinatorError(
							"heartbeat_timeout",
							true,
							"Realtime connection heartbeat timed out",
						);
					this.closeSocket(APPLICATION_CLOSE, "heartbeat timeout");
				},
			});
		}
	}

	subscribe(
		query: ConnectionSealedQuery,
		callbacks: ConnectionCallbacks,
		mode: "eager" | "on-demand" = "eager",
	): ConnectionHandle {
		if (this.disposed) throw new Error("Realtime client is closed");
		validateSealedQuery(query);
		const events = callbacks.events ?? this.events.createSubscription();
		const managed: ManagedSubscription = new ManagedSubscription(
			query,
			CapabilityDeadline.of(query),
			callbacks,
			events,
			new SubscriptionRecovery(this.options.reconnect, {
				resubscribe: () => this.sendSubscribe(managed),
				exhausted: (error) =>
					this.failLocalSubscription(managed, error),
				scheduled: (code, attempt, delayMs) =>
					events.retryScheduled(code, attempt, delayMs),
			}),
			mode,
		);
		if (mode === "on-demand")
			managed.subsets = new SubsetRequests({
				nextId: () => (++this.subsetId).toString(),
				liveId: () =>
					this.ready &&
					this.socket?.readyState === SOCKET_OPEN &&
					managed.state === "active"
						? managed.liveId
						: undefined,
				register: (liveId, subsetId, observer) => {
					const registration = this.reconciler.registerSubset(
						liveId,
						subsetId,
						observer,
					);
					return {
						...registration,
						cancel: (reason?: unknown) =>
							this.deliver(() => registration.cancel(reason)),
					};
				},
				send: (message) => this.send(message),
				transportFailed: (cause) => {
					this.pendingConnectionError =
						new ConnectionCoordinatorError(
							"connection_lost",
							true,
							"Realtime subset transport failed",
							{ cause },
						);
					this.closeSocket(
						APPLICATION_CLOSE,
						"subset transport failed",
					);
				},
			});
		this.managedSubscriptions.add(managed);
		this.activeSubscriptions.add(managed);
		this.cancelPreconnect();
		managed.events.started();
		if (this.terminalConnection) {
			this.failSubscription(managed, this.terminalConnection);
		} else {
			this.connect();
			if (this.ready) this.sendSubscribe(managed);
		}
		return Object.freeze({
			readSubset: (
				subset: ConnectionSealedSubset,
				signal?: AbortSignal,
			) => {
				if (managed.state !== "active" || !managed.subsets)
					return Promise.reject(
						new Error(
							"Subset reads require an active on-demand subscription",
						),
					);
				return managed.subsets.read(subset, signal);
			},
			renew: (
				replacement: ConnectionSealedQuery,
				receivedAt?: ClockReading,
			) => this.renew(managed, replacement, receivedAt),
			fail: (error: ConnectionCoordinatorError) =>
				this.failLocalSubscription(managed, error),
			unsubscribe: () => this.unsubscribe(managed),
		});
	}

	/**
	 * Opens the socket before the first subscription, so its handshake overlaps
	 * the request that seals the query. Closes it again when nothing subscribes
	 * within {@link PRECONNECT_IDLE_MS}. A socket that fails or closes before a
	 * subscription isn't retried: the first subscription connects again.
	 */
	preconnect(): void {
		if (
			this.disposed ||
			this.terminalConnection ||
			this.activeSubscriptions.size > 0
		)
			return;
		this.cancelPreconnect();
		this.connect();
		this.preconnectTimer = setTimeout(() => {
			this.preconnectTimer = undefined;
			if (this.activeSubscriptions.size === 0)
				this.closeSocket(NORMAL_CLOSE, "no active subscriptions");
		}, PRECONNECT_IDLE_MS);
	}

	close(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.cancelPreconnect();
		this.cancelReconnectEpisode();
		const error = new Error("Realtime client is closed");
		for (const subscription of this.managedSubscriptions) {
			subscription.subsets?.invalidate(error);
			subscription.recovery.cancel();
			this.rejectRenewals(subscription, error);
		}
		this.managedSubscriptions.clear();
		this.activeSubscriptions.clear();
		this.pendingRequests.clear();
		this.liveSubscriptions.clear();
		this.detachingLiveIds.clear();
		this.expiringLiveIds.clear();
		this.unansweredControlFrames.clear();
		this.reconciler.clear();
		this.closeSocket(NORMAL_CLOSE, "client closed");
	}

	private renew(
		subscription: ManagedSubscription,
		query: ConnectionSealedQuery,
		receivedAt?: ClockReading,
	): Promise<void> {
		validateSealedQuery(query);
		if (subscription.state === "closed") {
			return Promise.reject(
				new Error("Live-query subscription is closed"),
			);
		}
		if (subscription.state === "failed" || this.terminalConnection) {
			return Promise.reject(
				new ConnectionCoordinatorError(
					"connection_lost",
					false,
					"Realtime connection cannot recover",
				),
			);
		}
		const deadline = CapabilityDeadline.of(query, receivedAt);
		subscription.query = query;
		subscription.queryDeadline = deadline;
		this.rejectQueuedRenewals(
			subscription,
			new ConnectionCoordinatorError(
				"renewal_superseded",
				false,
				"Live-query renewal was superseded by a newer sealed query",
			),
		);
		const renewal = promiseWithResolvers<void>();
		const pending: Renewal = {
			query,
			deadline,
			resolve: () => renewal.resolve(),
			reject: renewal.reject,
		};
		subscription.queuedRenewals.push(pending);
		if (subscription.state === "awaiting_query") {
			subscription.state = "active";
			this.activeSubscriptions.add(subscription);
			subscription.callbacks.connecting();
			this.connect();
			if (this.ready) this.sendSubscribe(subscription);
			return renewal.promise;
		}
		this.sendNextRenewal(subscription);
		return renewal.promise;
	}

	private unsubscribe(subscription: ManagedSubscription): void {
		if (subscription.state === "closed") return;
		subscription.recovery.cancel();
		subscription.state = "closed";
		subscription.subsets?.invalidate(
			new Error("Live-query subscription is closed"),
		);
		this.managedSubscriptions.delete(subscription);
		this.activeSubscriptions.delete(subscription);
		subscription.events.unsubscribed();
		const inFlightRenewal = subscription.renewing?.deadline;
		this.rejectRenewals(
			subscription,
			new Error("Live-query subscription is closed"),
		);
		if (subscription.liveId) {
			this.detach(
				subscription.liveId,
				subscription.acceptedDeadline,
				inFlightRenewal,
			);
		}
		if (this.activeSubscriptions.size === 0) {
			this.cancelReconnectEpisode();
			this.closeSocket(NORMAL_CLOSE, "no active subscriptions");
		}
	}

	private connect(): void {
		if (
			this.disposed ||
			// A callback run by disconnected() subscribed or renewed. The
			// disconnect schedules one reconnect for every active subscription,
			// so a socket opened now would race it.
			this.disconnecting ||
			this.terminalConnection ||
			this.socket?.readyState === SOCKET_CONNECTING ||
			this.socket?.readyState === SOCKET_OPEN
		)
			return;
		// The current socket stopped being open without reporting close. Retire
		// it before replacing it, so its heartbeat stops and every subscription
		// resubscribes on the socket the scheduled reconnect opens.
		if (this.socket) {
			this.closeSocket(APPLICATION_CLOSE, "connection not open");
			return;
		}
		this.cancelReconnect();
		this.ready = false;
		this.events.connection.attemptStarted();
		let socket: WebSocketLike;
		try {
			socket = this.webSocketFactory(
				webSocketUrl(this.options.url),
				REALTIME_SUBPROTOCOL,
			);
		} catch (error) {
			// Without a subscription, such as after `preconnect()`, the first
			// subscription tries again.
			if (this.activeSubscriptions.size === 0) return;
			this.noteConnectionLost(error);
			this.scheduleReconnect();
			return;
		}
		this.socket = socket;
		socket.addEventListener("message", (event) => {
			if (this.socket !== socket) return;
			if (typeof event.data !== "string") {
				this.protocolFailure("server sent a non-text frame");
				return;
			}
			this.receive(event.data);
		});
		socket.addEventListener("close", () => {
			if (this.socket !== socket) return;
			this.heartbeat?.stop();
			this.socket = undefined;
			this.disconnected();
		});
		socket.addEventListener("error", () => {
			if (this.socket === socket) {
				this.closeSocket(APPLICATION_CLOSE, "connection failed");
			}
		});
	}

	private receive(text: string): void {
		try {
			const frame = decodeServerFrame(text);
			this.heartbeat?.received();
			this.route(frame.message, frame.mvcc);
		} catch (error) {
			this.protocolFailure(
				error instanceof Error
					? error.message
					: "invalid server message",
			);
		}
	}

	private route(message: ServerMessage, mvcc?: ParsedMvccSnapshot): void {
		if (!this.ready) {
			if (message.type === "ping") {
				this.send({ type: "pong", token: message.token });
				return;
			}
			if (message.type !== "ready") {
				throw new ProtocolError(
					"expected ready as the first server message",
				);
			}
			this.ready = true;
			this.send({
				type: "client_info",
				metadata: this.metadata,
			});
			this.events.connection.ready();
			this.pendingConnectionError = undefined;
			this.heartbeat?.start();
			this.armReconnectStability(this.socket);
			for (const subscription of this.activeSubscriptions) {
				this.sendSubscribe(subscription);
			}
			return;
		}

		switch (message.type) {
			case "ready":
				throw new ProtocolError("received duplicate ready");
			case "subscribed":
				this.admitted(message);
				return;
			case "subscribe_rejected":
				this.rejected(message);
				return;
			case "renewed":
				this.renewed(message.live_id);
				return;
			case "unsubscribed":
				this.unsubscribed(message.live_id);
				return;
			case "subscription_error":
				this.subscriptionError(message);
				return;
			case "connection_error":
				this.connectionError(message.code, message.message);
				return;
			case "client_warning":
				this.clientWarning(message);
				return;
			case "subset_start":
			case "subset_batch":
			case "subset_end":
			case "subset_error": {
				const subscription = this.liveSubscriptions.get(
					message.live_id,
				);
				// A read already sent when its parent terminates can receive a
				// read-scoped error after the parent's terminal message.
				if (message.type === "subset_error" && !subscription) return;
				this.deliver(() => this.reconciler.accept(message, mvcc));
				if (
					message.type === "subset_end" ||
					message.type === "subset_error"
				)
					subscription?.subsets?.terminal(
						message.subset_id,
						message.epoch,
					);
				return;
			}
			case "ping":
				this.send({ type: "pong", token: message.token });
				return;
			case "pong":
				this.events.connection.heartbeatPongReceived();
				return;
			case "baseline_sync_start":
			case "baseline_sync_batch":
			case "baseline_sync_end":
			case "open":
			case "keyed_results":
			case "segments_pending":
			case "reset_required":
			case "commit":
			case "progress":
				this.deliver(() => this.reconciler.accept(message, mvcc));
				return;
		}
	}

	/** Keep early resubscription outside synchronous wire or cancellation delivery. */
	private deliver<T>(operation: () => T): T {
		this.delivering += 1;
		try {
			return operation();
		} finally {
			this.delivering -= 1;
		}
	}

	private clientWarning(
		message: Extract<ServerMessage, { type: "client_warning" }>,
	): void {
		const warningKey = `${message.code}\0${message.message}`;
		if (this.reportedClientWarnings.has(warningKey)) return;
		this.reportedClientWarnings.add(warningKey);
		reportClientWarning(message.message);
	}

	private admitted(
		message: Extract<ServerMessage, { type: "subscribed" }>,
	): void {
		const request = this.pendingRequests.get(message.request_id);
		const subscription = request?.subscription;
		if (
			!request ||
			!subscription ||
			subscription.liveId ||
			this.liveSubscriptions.has(message.live_id)
		) {
			throw new ProtocolError("invalid subscription admission");
		}
		this.pendingRequests.delete(message.request_id);
		subscription.requestId = undefined;
		if (
			subscription.state === "closed" ||
			subscription.state === "failed"
		) {
			// Baseline/publication frames may already follow this admission on
			// the wire. Keep an inactive target until Unsubscribe is acknowledged.
			this.reconciler.add({
				liveId: message.live_id,
				epoch: message.epoch,
				firstSequence: message.first_sequence,
				columnCount: message.columns.length,
				target: subscription.callbacks.reconciliation,
				mode: subscription.mode,
			});
			this.detach(message.live_id, request.deadline);
			return;
		}
		if (subscription.state !== "active") {
			throw new ProtocolError("admitted an inactive subscription");
		}
		const acceptedCapability = subscription.requestedCapability;
		if (!acceptedCapability) {
			throw new ProtocolError(
				"admitted a subscription without a sealed query",
			);
		}
		subscription.liveId = message.live_id;
		subscription.acceptedCapability = acceptedCapability;
		subscription.acceptedDeadline = request.deadline;
		this.liveSubscriptions.set(message.live_id, subscription);
		subscription.callbacks.admitted(message.columns);
		this.reconciler.add({
			liveId: message.live_id,
			epoch: message.epoch,
			firstSequence: message.first_sequence,
			columnCount: message.columns.length,
			target: subscription.callbacks.reconciliation,
			mode: subscription.mode,
			lifecycle:
				subscription.mode === "on-demand"
					? {
							ready: () => subscription.recovery.ready(),
							interrupted: () => {
								subscription.subsets?.invalidate(
									new PublicLiveQueryError(
										"invalidated",
										true,
										"Subset read invalidated by reset",
									),
								);
								subscription.recovery.interrupted();
							},
						}
					: subscription.recovery,
		});
		// Report the admission before the renewal below, which may already
		// leave this live ID to expire and subscribe again.
		subscription.events.admitted();
		// Clear the request first: the renewal below may subscribe again.
		subscription.requestedCapability = undefined;
		if (acceptedCapability === subscription.query.capability) {
			this.resolveRenewals(subscription);
		} else if (subscription.queuedRenewals.length > 0) {
			this.sendNextRenewal(subscription);
		}
		if (
			subscription.mode === "on-demand" &&
			subscription.state === "active" &&
			subscription.liveId === message.live_id
		) {
			subscription.recovery.ready();
			subscription.callbacks.reconciliation.caughtUp();
			subscription.subsets?.dispatch();
		}
	}

	private rejected(
		message: Extract<ServerMessage, { type: "subscribe_rejected" }>,
	): void {
		const subscription = this.pendingRequests.get(
			message.request_id,
		)?.subscription;
		if (!subscription)
			throw new ProtocolError("unknown subscribe request ID");
		this.pendingRequests.delete(message.request_id);
		subscription.requestId = undefined;
		if (subscription.state === "closed" || subscription.state === "failed")
			return;
		if (
			message.code === "backend_overloaded" ||
			message.code === "backend_unavailable" ||
			message.code === "resource_exhausted"
		) {
			this.retrySubscription(subscription, message);
			return;
		}
		const replacementRequired = requiresReplacementQuery(message.code);
		const error = new ConnectionCoordinatorError(
			message.code,
			replacementRequired,
			message.message,
			{ sqlState: message.sqlstate },
		);
		if (replacementRequired) {
			this.awaitReplacementQuery(
				subscription,
				subscription.requestedCapability,
				error,
			);
			return;
		}
		this.failSubscription(subscription, error);
	}

	private renewed(liveId: string): void {
		this.controlFrameAnswered(liveId);
		// A renewal sent before unsubscribe may finish while detach is pending.
		if (this.detachingLiveIds.has(liveId)) return;
		if (this.expiringLiveIds.has(liveId)) {
			// Realtime accepted a renewal sent before the live ID was left to
			// expire, so it now holds that renewal's capability. End the live ID
			// now if that capability leaves time, instead of at its expiry.
			const renewal = this.expiringLiveIds.get(liveId);
			if (renewal?.addressable()) {
				this.expiringLiveIds.delete(liveId);
				this.sendUnsubscribe(liveId);
			} else {
				this.expiringLiveIds.set(liveId, undefined);
			}
			return;
		}
		const subscription = this.liveSubscriptions.get(liveId);
		if (!subscription?.renewing)
			throw new ProtocolError("unexpected renewal response");
		const renewal = subscription.renewing;
		subscription.renewing = undefined;
		subscription.acceptedCapability = renewal.query.capability;
		subscription.acceptedDeadline = renewal.deadline;
		renewal.resolve();
		subscription.events.renewed();
		this.sendNextRenewal(subscription);
	}

	private unsubscribed(liveId: string): void {
		this.controlFrameAnswered(liveId);
		if (this.detachingLiveIds.delete(liveId)) {
			this.reconciler.remove(liveId);
			return;
		}
		const subscription = this.liveSubscriptions.get(liveId);
		if (!subscription)
			throw new ProtocolError("unknown unsubscribed live ID");
		this.liveSubscriptions.delete(liveId);
		this.reconciler.remove(liveId);
		subscription.liveId = undefined;
		if (subscription.state !== "closed") {
			throw new ProtocolError("server detached an active subscription");
		}
	}

	private subscriptionError(
		message: Extract<ServerMessage, { type: "subscription_error" }>,
	): void {
		const { live_id: liveId, code, sqlstate: sqlState } = message;
		// Other codes end the live ID without answering a frame still in flight
		// for it; Realtime will treat that frame as naming an unknown live ID.
		if (code === "renewal_failed") this.controlFrameAnswered(liveId, false);
		// Cancellation can already be queued when we unsubscribe a late admission.
		if (this.detachingLiveIds.has(liveId)) return;
		// A live ID left to expire ends here, usually with authorization_expired.
		if (this.expiringLiveIds.delete(liveId)) {
			this.reconciler.remove(liveId);
			return;
		}
		const subscription = this.liveSubscriptions.get(liveId);
		if (!subscription)
			throw new ProtocolError("unknown subscription error live ID");
		if (code === "backend_overloaded" || code === "upstream_cancelled") {
			this.retrySubscription(subscription, message);
			return;
		}
		const replacementRequired = requiresReplacementQuery(code);
		const error = new ConnectionCoordinatorError(
			code,
			replacementRequired,
			message.message,
			{ sqlState },
		);
		if (replacementRequired) {
			this.awaitReplacementQuery(
				subscription,
				subscription.acceptedCapability,
				error,
			);
			return;
		}
		this.failSubscription(subscription, error);
	}

	/** Retry subscribe_rejected and subscription_error with optional hint. */
	private retrySubscription(
		subscription: ManagedSubscription,
		message: Extract<
			ServerMessage,
			{ type: "subscribe_rejected" | "subscription_error" }
		>,
	): void {
		const error = new ConnectionCoordinatorError(
			message.code,
			false,
			message.message,
			{ sqlState: message.sqlstate },
		);
		if (!subscription.recovery.retry(error, message.retry_after_ms)) {
			this.failSubscription(subscription, error);
			return;
		}
		if (subscription.requestId)
			this.pendingRequests.delete(subscription.requestId);
		if (subscription.liveId) {
			this.liveSubscriptions.delete(subscription.liveId);
			this.reconciler.remove(subscription.liveId);
		}
		subscription.resetWire();
		subscription.callbacks.connecting();
	}

	private connectionError(code: string, message: string): void {
		// Among other violations, Realtime reports `protocol_error` when a
		// `renew` or `unsubscribe` names a live ID it has already ended. So a
		// frame that arrived after its capability expired ends the connection.
		// The checks before sending make that rare but can't rule it out.
		// Reconnect once for it and resubscribe with the newest capabilities,
		// but only when it can be that: some `renew` or `unsubscribe` sent on
		// this socket is still unanswered. The retry is used up until Realtime
		// answers a `renew` or `unsubscribe` again, so a fault that repeats
		// without one in between still ends the connection.
		const retryServerProtocolError =
			code === "protocol_error" &&
			this.reconnect !== undefined &&
			!this.serverProtocolRetryUsed &&
			this.unansweredControlFrames.size > 0;
		const retryable =
			retryServerProtocolError ||
			[
				"resource_exhausted",
				"slow_consumer",
				"heartbeat_timeout",
				"backend_session_lost",
				"fence_failed",
				"internal_error",
			].includes(code);
		if (retryable) {
			if (retryServerProtocolError && this.activeSubscriptions.size > 0)
				this.serverProtocolRetryUsed = true;
			this.pendingConnectionError = new ConnectionCoordinatorError(
				code,
				true,
				message,
			);
			// Not the server's message: a browser refuses a close reason over
			// 123 bytes. The error above keeps it.
			this.closeSocket(APPLICATION_CLOSE, "server connection error");
		} else {
			this.failConnection(
				new ConnectionCoordinatorError(code, false, message),
			);
		}
	}

	private sendSubscribe(subscription: ManagedSubscription): void {
		if (
			subscription.state !== "active" ||
			!this.ready ||
			subscription.recovery.waiting ||
			subscription.requestId ||
			subscription.liveId
		)
			return;
		this.requestId += 1n;
		const requestId = this.requestId.toString();
		subscription.requestId = requestId;
		subscription.requestedCapability = subscription.query.capability;
		this.pendingRequests.set(requestId, {
			subscription,
			deadline: subscription.queryDeadline,
		});
		if (subscription.queuedRenewals.length > 0) {
			subscription.events.renewalStarted();
		}
		this.send({
			type: "subscribe",
			request_id: requestId,
			authorization: subscription.query.capability,
			...(subscription.mode === "on-demand"
				? { mode: subscription.mode }
				: {}),
		});
	}

	private sendNextRenewal(subscription: ManagedSubscription): void {
		if (
			subscription.state !== "active" ||
			subscription.renewing ||
			!subscription.liveId ||
			!this.ready
		)
			return;
		const next = subscription.queuedRenewals[0];
		if (!next) return;
		const held = subscription.acceptedDeadline;
		// A device clock running ahead makes every capability look close to
		// expiry, the replacement too. Resubscribing would then repeat on every
		// refresh, so renew as usual while the held capability's own lifetime
		// still covers the margin.
		const clockAhead =
			held !== undefined &&
			!next.deadline.addressable() &&
			held.withinLifetime();
		if (!held?.addressable() && !clockAhead) {
			this.resubscribeBeforeExpiry(subscription);
			return;
		}
		const liveId = subscription.liveId;
		subscription.queuedRenewals.shift();
		subscription.renewing = next;
		subscription.events.renewalStarted();
		this.sendControlFrame(liveId, {
			type: "renew",
			live_id: liveId,
			authorization: next.query.capability,
		});
	}

	/**
	 * The capability Realtime holds for this live ID may expire before a renew
	 * reaches it. Leave the live ID for Realtime to end and subscribe again
	 * with the newest capability, as after `authorization_expired`. Queued
	 * renewals settle when the new subscription is admitted. The subscription
	 * shows `connecting` until the new subscription's first result.
	 */
	private resubscribeBeforeExpiry(subscription: ManagedSubscription): void {
		// A listener renewed during a delivery. Leaving the live ID now would
		// reset the subscription under results still being delivered to it, so
		// decide again once the delivery has finished.
		if (this.delivering > 0) {
			if (subscription.resubscribeDeferred) return;
			subscription.resubscribeDeferred = true;
			queueMicrotask(() => {
				subscription.resubscribeDeferred = false;
				this.sendNextRenewal(subscription);
			});
			return;
		}
		const liveId = subscription.liveId;
		if (!liveId) return;
		this.leaveToExpire(liveId);
		subscription.resetWire();
		subscription.events.resubscribedBeforeExpiry();
		subscription.callbacks.connecting();
		this.sendSubscribe(subscription);
	}

	/**
	 * Stop delivering a live ID's frames and end it on the server. If its
	 * capability may expire before an `unsubscribe` reaches Realtime, or its
	 * expiry is unknown, leave it for Realtime to end at expiry instead.
	 * `inFlightRenewal` is the deadline of a renewal sent for the live ID and
	 * not yet answered.
	 */
	private detach(
		liveId: string,
		deadline: CapabilityDeadline | undefined,
		inFlightRenewal?: CapabilityDeadline,
	): void {
		// Realtime may already hold the in-flight renewal's capability, which
		// can expire sooner than the one it replaces.
		if (
			!deadline?.addressable() ||
			inFlightRenewal?.addressable() === false
		) {
			this.leaveToExpire(liveId, inFlightRenewal);
			return;
		}
		this.reconciler.deactivate(liveId);
		this.liveSubscriptions.delete(liveId);
		this.sendUnsubscribe(liveId);
	}

	private sendUnsubscribe(liveId: string): void {
		this.detachingLiveIds.add(liveId);
		this.sendControlFrame(liveId, { type: "unsubscribe", live_id: liveId });
	}

	/**
	 * Send a `renew` or `unsubscribe`, counting it as unanswered first: a
	 * transport may deliver the reply, or close, before `send()` returns.
	 */
	private sendControlFrame(
		liveId: string,
		message: Parameters<typeof encodeClientMessage>[0],
	): void {
		if (!this.socket || this.socket.readyState !== SOCKET_OPEN) return;
		this.controlFrameSent(liveId);
		this.send(message);
	}

	private leaveToExpire(
		liveId: string,
		inFlightRenewal?: CapabilityDeadline,
	): void {
		this.reconciler.deactivate(liveId);
		this.liveSubscriptions.delete(liveId);
		this.expiringLiveIds.set(liveId, inFlightRenewal);
	}

	private controlFrameSent(liveId: string): void {
		this.unansweredControlFrames.set(
			liveId,
			(this.unansweredControlFrames.get(liveId) ?? 0) + 1,
		);
	}

	/**
	 * Realtime answered one `renew` or `unsubscribe` for `liveId`. An accepted
	 * one shows it handles them correctly, so a later server-reported
	 * `protocol_error` may reconnect again.
	 */
	private controlFrameAnswered(liveId: string, accepted = true): void {
		const count = this.unansweredControlFrames.get(liveId) ?? 0;
		if (count === 0) return;
		if (count === 1) this.unansweredControlFrames.delete(liveId);
		else this.unansweredControlFrames.set(liveId, count - 1);
		if (accepted) this.serverProtocolRetryUsed = false;
	}

	private disconnected(): void {
		this.ready = false;
		this.cancelStabilityTimer();
		this.pendingRequests.clear();
		this.liveSubscriptions.clear();
		this.detachingLiveIds.clear();
		this.expiringLiveIds.clear();
		this.unansweredControlFrames.clear();
		this.reconciler.clear();
		if (
			!this.disposed &&
			!this.terminalConnection &&
			this.activeSubscriptions.size > 0
		) {
			this.noteConnectionLost(this.pendingConnectionError);
		}
		// Reset every peer before callbacks can synchronously unsubscribe one.
		for (const subscription of this.activeSubscriptions)
			subscription.resetWire();
		this.disconnecting = true;
		try {
			for (const subscription of this.activeSubscriptions) {
				subscription.callbacks.connecting();
			}
		} finally {
			this.disconnecting = false;
		}
		if (
			!this.disposed &&
			!this.terminalConnection &&
			this.activeSubscriptions.size > 0
		) {
			this.scheduleReconnect();
		}
	}

	private scheduleReconnect(): void {
		if (!this.reconnect) {
			this.reconnectExhausted();
			return;
		}
		let attempt: ReconnectAttempt | undefined;
		try {
			attempt = this.reconnect.next();
		} catch {
			this.reconnectExhausted();
			return;
		}
		if (!attempt) {
			this.reconnectExhausted();
			return;
		}
		this.events.connection.reconnectScheduled(
			attempt.attempt,
			attempt.delayMs,
		);
		if (
			this.reconnectDeadlineTimer === undefined &&
			Number.isFinite(attempt.remainingMs)
		) {
			const episodeGeneration = ++this.reconnectEpisodeGeneration;
			// Keep the absolute safety bound on the host clock. An injected,
			// accelerated backoff timer must not disable or distort it.
			this.reconnectDeadlineTimer = setDeadlineTimer(() => {
				this.reconnectDeadlineTimer = undefined;
				if (
					episodeGeneration === this.reconnectEpisodeGeneration &&
					this.reconnect?.active
				)
					this.reconnectExhausted();
			}, attempt.remainingMs);
		}
		const generation = ++this.reconnectGeneration;
		this.reconnectTimer = this.reconnect.setTimer(() => {
			if (
				generation !== this.reconnectGeneration ||
				this.disposed ||
				this.terminalConnection ||
				this.activeSubscriptions.size === 0
			)
				return;
			this.reconnectTimer = undefined;
			this.connect();
		}, attempt.delayMs);
	}

	private armReconnectStability(socket: WebSocketLike | undefined): void {
		if (!socket || !this.reconnect?.active) return;
		this.cancelStabilityTimer();
		const episodeGeneration = this.reconnectEpisodeGeneration;
		this.stabilityTimer = this.reconnect.setTimer(() => {
			// A socket that stopped being open isn't stable, even if it hasn't
			// reported close yet.
			if (
				episodeGeneration !== this.reconnectEpisodeGeneration ||
				this.socket !== socket ||
				!this.ready ||
				socket.readyState !== SOCKET_OPEN
			)
				return;
			this.stabilityTimer = undefined;
			this.reconnect?.reset();
			this.cancelReconnectDeadline();
			this.events.connection.stable();
		}, this.reconnect.stabilityMs);
	}

	private reconnectExhausted(): void {
		if (this.terminalConnection) return;
		const error = new ConnectionCoordinatorError(
			"connection_lost",
			false,
			"Realtime connection could not be restored",
		);
		this.events.connection.reconnectExhausted(error);
		this.terminateConnection(error);
	}

	private failSubscription(
		subscription: ManagedSubscription,
		error: ConnectionCoordinatorError,
	): void {
		this.terminateSubscription(subscription, error, () =>
			subscription.events.failed(error),
		);
	}

	private terminateSubscription(
		subscription: ManagedSubscription,
		error: ConnectionCoordinatorError,
		beforeCallbacks?: () => void,
	): void {
		subscription.recovery.cancel();
		subscription.state = "failed";
		this.activeSubscriptions.delete(subscription);
		if (subscription.requestId)
			this.pendingRequests.delete(subscription.requestId);
		if (subscription.liveId) {
			this.liveSubscriptions.delete(subscription.liveId);
			this.reconciler.remove(subscription.liveId);
		}
		subscription.resetWire();
		this.rejectRenewals(subscription, error);
		beforeCallbacks?.();
		subscription.callbacks.failed(error);
	}

	private failLocalSubscription(
		subscription: ManagedSubscription,
		error: ConnectionCoordinatorError,
	): void {
		if (subscription.state === "failed" || subscription.state === "closed")
			return;
		subscription.recovery.cancel();
		subscription.state = "failed";
		this.activeSubscriptions.delete(subscription);
		const liveId = subscription.liveId;
		if (liveId)
			this.detach(
				liveId,
				subscription.acceptedDeadline,
				subscription.renewing?.deadline,
			);
		// A local retry deadline can expire while admission is in flight. Keep
		// its correlation until the reply so a late acceptance is unsubscribed.
		subscription.resetWire();
		this.rejectRenewals(subscription, error);
		subscription.events.failed(error);
		subscription.callbacks.failed(error);
		if (this.activeSubscriptions.size === 0) {
			this.cancelReconnectEpisode();
			this.closeSocket(NORMAL_CLOSE, "no active subscriptions");
		}
	}

	private awaitReplacementQuery(
		subscription: ManagedSubscription,
		rejectedCapability: string | undefined,
		error: ConnectionCoordinatorError,
	): void {
		this.activeSubscriptions.delete(subscription);
		if (subscription.requestId)
			this.pendingRequests.delete(subscription.requestId);
		if (subscription.liveId) {
			this.liveSubscriptions.delete(subscription.liveId);
			this.reconciler.remove(subscription.liveId);
		}
		subscription.resetWire();
		subscription.events.queryUnavailable(error);
		subscription.callbacks.queryUnavailable();
		if (
			this.disposed ||
			subscription.state === "closed" ||
			subscription.state === "failed"
		)
			return;

		if (
			rejectedCapability !== undefined &&
			subscription.query.capability !== rejectedCapability
		) {
			subscription.state = "active";
			this.activeSubscriptions.add(subscription);
			subscription.callbacks.connecting();
			this.connect();
			if (this.ready) this.sendSubscribe(subscription);
			return;
		}

		subscription.state = "awaiting_query";
		this.rejectRenewals(subscription, error);
	}

	private protocolFailure(message: string): void {
		this.failConnection(
			new ConnectionCoordinatorError("protocol_error", false, message),
		);
	}

	private failConnection(error: ConnectionCoordinatorError): void {
		if (this.terminalConnection) return;
		this.events.connection.failed(error);
		this.terminateConnection(error);
	}

	private terminateConnection(error: ConnectionCoordinatorError): void {
		this.terminalConnection = error;
		this.cancelReconnectEpisode();
		const subscriptions = [...this.managedSubscriptions].filter(
			(subscription) =>
				subscription.state === "active" ||
				subscription.state === "awaiting_query",
		);
		for (const subscription of subscriptions) {
			this.terminateSubscription(subscription, error);
		}
		this.closeSocket(APPLICATION_CLOSE, "protocol failure");
	}

	private rejectRenewals(
		subscription: ManagedSubscription,
		error: Error,
	): void {
		subscription.renewing?.reject(error);
		subscription.renewing = undefined;
		this.rejectQueuedRenewals(subscription, error);
	}

	private rejectQueuedRenewals(
		subscription: ManagedSubscription,
		error: Error,
	): void {
		for (const renewal of subscription.queuedRenewals)
			renewal.reject(error);
		subscription.queuedRenewals = [];
	}

	private resolveRenewals(subscription: ManagedSubscription): void {
		const renewed =
			subscription.renewing !== undefined ||
			subscription.queuedRenewals.length > 0;
		subscription.renewing?.resolve();
		subscription.renewing = undefined;
		for (const renewal of subscription.queuedRenewals) renewal.resolve();
		subscription.queuedRenewals = [];
		if (renewed) subscription.events.renewed();
	}

	private send(message: Parameters<typeof encodeClientMessage>[0]): boolean {
		if (!this.socket || this.socket.readyState !== SOCKET_OPEN)
			return false;
		this.socket.send(encodeClientMessage(message));
		return true;
	}

	private closeSocket(code: number, reason: string): void {
		this.heartbeat?.stop();
		const socket = this.socket;
		if (!socket) return;
		let forceCloseTimer: ReturnType<typeof setTimeout> | undefined;
		socket.addEventListener("close", () => {
			if (forceCloseTimer !== undefined) clearTimeout(forceCloseTimer);
			forceCloseTimer = undefined;
		});
		// Detach before close(): it can synchronously emit error, and a failed
		// handshake may never emit close. Retire the wire attempt ourselves.
		this.socket = undefined;
		try {
			if (socket.readyState < SOCKET_CLOSING) socket.close(code, reason);
			const terminate = socket.terminate?.bind(socket);
			if (terminate && socket.readyState < SOCKET_CLOSED) {
				forceCloseTimer = setTimeout(() => {
					forceCloseTimer = undefined;
					if (socket.readyState < SOCKET_CLOSED) terminate();
				}, SOCKET_CLOSE_GRACE_MS);
			}
		} finally {
			this.disconnected();
		}
	}

	private cancelPreconnect(): void {
		if (this.preconnectTimer !== undefined)
			clearTimeout(this.preconnectTimer);
		this.preconnectTimer = undefined;
	}

	private cancelReconnect(): void {
		this.reconnectGeneration += 1;
		if (this.reconnectTimer !== undefined)
			this.reconnect?.clearTimer(this.reconnectTimer);
		this.reconnectTimer = undefined;
	}

	private cancelStabilityTimer(): void {
		if (this.stabilityTimer !== undefined)
			this.reconnect?.clearTimer(this.stabilityTimer);
		this.stabilityTimer = undefined;
	}

	private cancelReconnectDeadline(): void {
		this.reconnectEpisodeGeneration += 1;
		if (this.reconnectDeadlineTimer !== undefined) {
			this.reconnectDeadlineTimer();
		}
		this.reconnectDeadlineTimer = undefined;
	}

	private cancelReconnectEpisode(): void {
		this.cancelReconnect();
		this.cancelStabilityTimer();
		this.cancelReconnectDeadline();
		this.reconnect?.reset();
		this.serverProtocolRetryUsed = false;
		this.pendingConnectionError = undefined;
		this.events.connection.episodeEnded();
	}

	private noteConnectionLost(error?: unknown): void {
		this.events.connection.lost(error, this.activeSubscriptions.size);
	}

	private reconciliationEvents(): ReconciliationEventSink {
		return {
			publicationCommitted: (bodyCount) =>
				this.events.connection.publicationCommitted(bodyCount),
		};
	}
}

function reportClientWarning(message: string): void {
	try {
		if (typeof console !== "undefined") {
			console.error(`[Neon Realtime] ${message}`);
		}
	} catch {
		// Console implementations must never interrupt live-query delivery.
	}
}

/**
 * Neon's API and `NEON_REALTIME_URL` give the endpoint as `https://`. Older browsers'
 * WebSocket constructors throw on that scheme, which would retry forever.
 */
function webSocketUrl(url: string): string {
	return url.replace(/^http(?=s?:)/, "ws");
}

function defaultWebSocketFactory(
	url: string,
	protocols: string | string[],
): WebSocketLike {
	return new WebSocket(url, protocols);
}

function validateSealedQuery(query: ConnectionSealedQuery): void {
	if (!query || typeof query.capability !== "string" || !query.capability) {
		throw new Error("Invalid sealed live query");
	}
}

function requiresReplacementQuery(code: string): boolean {
	return code === "authorization_expired";
}

function promiseWithResolvers<Value>(): {
	readonly promise: Promise<Value>;
	readonly resolve: (value: Value | PromiseLike<Value>) => void;
	readonly reject: (reason?: unknown) => void;
} {
	let resolve!: (value: Value | PromiseLike<Value>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}
