import { clientMetadata, type RealtimeWrapper } from "../../usage-metadata.js";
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
import {
	BaselineSyncPublicationReconciler,
	type ReconciliationEventSink,
	type ReconciliationTarget,
} from "../reconciliation/reconciler.js";
import { isEnvelopeCapability } from "../sealed-query.js";
import type { WebSocketFactory, WebSocketLike } from "../types.js";
import { ConnectionHeartbeat, type HeartbeatOptions } from "./heartbeat.js";
import {
	type ReconnectAttempt,
	ReconnectBackoff,
	type ReconnectOptions,
	type ReconnectTimer,
} from "./reconnect.js";
import { SubscriptionRecovery } from "./subscription-recovery.js";
import { setDeadlineTimer } from "./timer.js";

const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const SOCKET_CLOSING = 2;
const SOCKET_CLOSED = 3;
const SOCKET_CLOSE_GRACE_MS = 1_000;
const NORMAL_CLOSE = 1_000;
const APPLICATION_CLOSE = 4_000;
// After a backend session ends, a held envelope with less life left than this
// is replaced before resubscribing: it would soon need renewing anyway.
const SESSION_RECOVERY_MIN_LIFETIME_MS = 30_000;

export interface ConnectionSealedQuery {
	readonly capability: string;
	/** Capability expiry as Unix milliseconds, when known. */
	readonly expiresAt?: number;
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
	renew(query: ConnectionSealedQuery): Promise<void>;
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
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
}

type ManagedSubscriptionState =
	| "active"
	| "awaiting_query"
	| "failed"
	| "closed";

class ManagedSubscription {
	state: ManagedSubscriptionState = "active";
	requestId?: string;
	requestedCapability?: string;
	acceptedCapability?: string;
	liveId?: string;
	renewing?: Renewal;
	queuedRenewals: Renewal[] = [];
	/**
	 * Set when the backend session ends, until re-admission, even across a
	 * second session loss. A password change ends the session, so the next
	 * `authorization_failed` gets one retry with a fresh envelope before it
	 * reaches the app. `requireEnvelope` latches once the subscription is
	 * recovering a v3 envelope: the legacy secret would skip the login check
	 * that may have just failed.
	 */
	sessionRecovery?: { freshRetryUsed: boolean; requireEnvelope: boolean };
	/** Set after `renewal_failed` until re-admission: one resubscribe only. */
	resubscribedAfterRenewalFailure = false;

	constructor(
		public query: ConnectionSealedQuery,
		readonly callbacks: ConnectionCallbacks,
		readonly events: SubscriptionEventSink,
		readonly recovery: SubscriptionRecovery,
	) {}

	/** Forget a detached wire attempt, preserving renewals for re-admission. */
	resetWire(): void {
		this.recovery.interrupted();
		this.requestId = undefined;
		this.requestedCapability = undefined;
		this.acceptedCapability = undefined;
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
	private readonly pendingRequests = new Map<string, ManagedSubscription>();
	private readonly liveSubscriptions = new Map<string, ManagedSubscription>();
	private readonly detachingLiveIds = new Set<string>();
	private readonly reconciler: BaselineSyncPublicationReconciler;
	private readonly webSocketFactory: WebSocketFactory;
	private readonly metadata: string;
	private readonly reconnect?: ReconnectBackoff;
	private readonly heartbeat?: ConnectionHeartbeat;
	private readonly events: ClientEventSink;
	private socket?: WebSocketLike;
	private reconnectTimer?: ReconnectTimer;
	private reconnectDeadlineTimer?: ReconnectTimer;
	private stabilityTimer?: ReconnectTimer;
	private reconnectGeneration = 0;
	private reconnectEpisodeGeneration = 0;
	private readonly reportedClientWarnings = new Set<string>();
	private requestId = 0n;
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
	): ConnectionHandle {
		if (this.disposed) throw new Error("Realtime client is closed");
		validateSealedQuery(query);
		const events = callbacks.events ?? this.events.createSubscription();
		const managed: ManagedSubscription = new ManagedSubscription(
			query,
			callbacks,
			events,
			new SubscriptionRecovery(this.options.reconnect, {
				resubscribe: () => this.sendSubscribe(managed),
				exhausted: (error) =>
					this.failLocalSubscription(managed, error),
				scheduled: (code, attempt, delayMs) =>
					events.retryScheduled(code, attempt, delayMs),
			}),
		);
		this.managedSubscriptions.add(managed);
		this.activeSubscriptions.add(managed);
		managed.events.started();
		if (this.terminalConnection) {
			this.failSubscription(managed, this.terminalConnection);
		} else {
			this.connect();
			if (this.ready) this.sendSubscribe(managed);
		}
		return Object.freeze({
			renew: (replacement: ConnectionSealedQuery) =>
				this.renew(managed, replacement),
			fail: (error: ConnectionCoordinatorError) =>
				this.failLocalSubscription(managed, error),
			unsubscribe: () => this.unsubscribe(managed),
		});
	}

	close(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.cancelReconnectEpisode();
		const error = new Error("Realtime client is closed");
		for (const subscription of this.managedSubscriptions) {
			subscription.recovery.cancel();
			this.rejectRenewals(subscription, error);
		}
		this.managedSubscriptions.clear();
		this.activeSubscriptions.clear();
		this.pendingRequests.clear();
		this.liveSubscriptions.clear();
		this.detachingLiveIds.clear();
		this.reconciler.clear();
		this.closeSocket(NORMAL_CLOSE, "client closed");
	}

	private renew(
		subscription: ManagedSubscription,
		query: ConnectionSealedQuery,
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
		subscription.query = query;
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
			resolve: () => renewal.resolve(),
			reject: renewal.reject,
		};
		subscription.queuedRenewals.push(pending);
		if (subscription.state === "awaiting_query") {
			if (refusesInRecovery(subscription)) {
				// Fail now, rather than open a socket only to refuse it there.
				this.failSubscription(subscription, legacyRecoveryRefused());
				return renewal.promise;
			}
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
		this.managedSubscriptions.delete(subscription);
		this.activeSubscriptions.delete(subscription);
		subscription.events.unsubscribed();
		this.rejectRenewals(
			subscription,
			new Error("Live-query subscription is closed"),
		);
		if (subscription.liveId) {
			this.reconciler.deactivate(subscription.liveId);
			this.liveSubscriptions.delete(subscription.liveId);
			this.detachingLiveIds.add(subscription.liveId);
			this.send({ type: "unsubscribe", live_id: subscription.liveId });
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
				this.options.url,
				REALTIME_SUBPROTOCOL,
			);
		} catch (error) {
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
				this.reconciler.accept(message, mvcc);
				return;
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
		const subscription = this.pendingRequests.get(message.request_id);
		if (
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
			});
			this.reconciler.deactivate(message.live_id);
			this.detachingLiveIds.add(message.live_id);
			this.send({ type: "unsubscribe", live_id: message.live_id });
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
		subscription.sessionRecovery = undefined;
		subscription.resubscribedAfterRenewalFailure = false;
		this.liveSubscriptions.set(message.live_id, subscription);
		subscription.callbacks.admitted(message.columns);
		this.reconciler.add({
			liveId: message.live_id,
			epoch: message.epoch,
			firstSequence: message.first_sequence,
			columnCount: message.columns.length,
			target: subscription.callbacks.reconciliation,
			lifecycle: subscription.recovery,
		});
		if (acceptedCapability === subscription.query.capability) {
			this.resolveRenewals(subscription);
		} else if (subscription.queuedRenewals.length > 0) {
			this.sendNextRenewal(subscription);
		}
		subscription.requestedCapability = undefined;
		subscription.events.admitted();
	}

	private rejected(
		message: Extract<ServerMessage, { type: "subscribe_rejected" }>,
	): void {
		const subscription = this.pendingRequests.get(message.request_id);
		if (!subscription)
			throw new ProtocolError("unknown subscribe request ID");
		this.pendingRequests.delete(message.request_id);
		subscription.requestId = undefined;
		if (subscription.state === "closed" || subscription.state === "failed")
			return;
		if (
			message.code === "backend_overloaded" ||
			message.code === "backend_unavailable" ||
			message.code === "resource_exhausted" ||
			// The proxy's advice is to retry with backoff: the replica is
			// starting, its OIDC keys are not loaded, or logins are throttled.
			message.code === "service_unavailable"
		) {
			this.retrySubscription(subscription, message);
			return;
		}
		const recovery = subscription.sessionRecovery;
		const retryWithFreshQuery =
			message.code === "authorization_failed" &&
			recovery !== undefined &&
			!recovery.freshRetryUsed;
		if (recovery && retryWithFreshQuery) {
			recovery.freshRetryUsed = true;
			if (isEnvelopeCapability(subscription.requestedCapability ?? "")) {
				recovery.requireEnvelope = true;
			}
		}
		const replacementRequired =
			retryWithFreshQuery || requiresReplacementQuery(message.code);
		const error = new ConnectionCoordinatorError(
			message.code,
			replacementRequired,
			message.message,
			{ sqlState: message.sqlstate },
		);
		if (replacementRequired) {
			// The held envelope may carry a password that just changed. Wait in
			// `stale` for one from the app, unless a newer one is already here.
			// For the fresh retry, one queued before this rejection doesn't
			// count: it may carry the login that was just rejected.
			this.awaitReplacementQuery(
				subscription,
				retryWithFreshQuery
					? subscription.query.capability
					: subscription.requestedCapability,
				error,
			);
			return;
		}
		this.failSubscription(subscription, error);
	}

	private renewed(liveId: string): void {
		// A renewal sent before unsubscribe may finish while detach is pending.
		if (this.detachingLiveIds.has(liveId)) return;
		const subscription = this.liveSubscriptions.get(liveId);
		if (!subscription?.renewing)
			throw new ProtocolError("unexpected renewal response");
		const renewal = subscription.renewing;
		subscription.renewing = undefined;
		subscription.acceptedCapability = renewal.query.capability;
		renewal.resolve();
		subscription.events.renewed();
		this.sendNextRenewal(subscription);
	}

	private unsubscribed(liveId: string): void {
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
		// Cancellation can already be queued when we unsubscribe a late admission.
		if (this.detachingLiveIds.has(liveId)) return;
		const subscription = this.liveSubscriptions.get(liveId);
		if (!subscription)
			throw new ProtocolError("unknown subscription error live ID");
		if (code === "backend_overloaded" || code === "upstream_cancelled") {
			this.retrySubscription(subscription, message);
			return;
		}
		if (
			code === "renewal_failed" &&
			!subscription.resubscribedAfterRenewalFailure
		) {
			// A renewal must use its subscription's scheme, so after a switch
			// from the secret to envelopes the renewal fails. Resubscribe once
			// with the envelope the renewal carried.
			subscription.resubscribedAfterRenewalFailure = true;
			this.resubscribeWithLatestQuery(subscription, code);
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
		const retryable = [
			"resource_exhausted",
			"slow_consumer",
			"heartbeat_timeout",
			"backend_session_lost",
			"fence_failed",
			"internal_error",
		].includes(code);
		if (retryable) {
			const error = new ConnectionCoordinatorError(code, true, message);
			if (code === "backend_session_lost")
				this.beginSessionRecovery(error);
			this.pendingConnectionError = error;
			this.closeSocket(APPLICATION_CLOSE, message);
		} else {
			this.failConnection(
				new ConnectionCoordinatorError(code, false, message),
			);
		}
	}

	/**
	 * The backend session ended, as it does after a password change. Arm one
	 * fresh-envelope retry per subscription, unless it is already recovering,
	 * and replace held envelopes that expire within 30 seconds before
	 * resubscribing.
	 */
	private beginSessionRecovery(error: ConnectionCoordinatorError): void {
		const now = Date.now();
		for (const subscription of [...this.managedSubscriptions]) {
			if (
				subscription.state !== "active" &&
				subscription.state !== "awaiting_query"
			)
				continue;
			subscription.sessionRecovery ??= {
				freshRetryUsed: false,
				requireEnvelope: false,
			};
			const recovery = subscription.sessionRecovery;
			// The capability in use: admitted, or awaiting its answer, or held.
			if (
				isEnvelopeCapability(
					subscription.acceptedCapability ??
						subscription.requestedCapability ??
						subscription.query.capability,
				)
			) {
				recovery.requireEnvelope = true;
			}
			const expiresAt = subscription.query.expiresAt;
			if (
				subscription.state === "active" &&
				expiresAt !== undefined &&
				expiresAt - now <= SESSION_RECOVERY_MIN_LIFETIME_MS
			) {
				this.awaitReplacementQuery(
					subscription,
					subscription.query.capability,
					error,
				);
			}
		}
	}

	/** Drop the live wire subscription and subscribe again at once. */
	private resubscribeWithLatestQuery(
		subscription: ManagedSubscription,
		code: string,
	): void {
		if (subscription.liveId) {
			this.liveSubscriptions.delete(subscription.liveId);
			this.reconciler.remove(subscription.liveId);
		}
		subscription.resetWire();
		subscription.events.retryScheduled(code, 1, 0);
		subscription.callbacks.connecting();
		this.sendSubscribe(subscription);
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
		if (refusesInRecovery(subscription)) {
			this.failSubscription(subscription, legacyRecoveryRefused());
			return;
		}
		this.requestId += 1n;
		const requestId = this.requestId.toString();
		subscription.requestId = requestId;
		subscription.requestedCapability = subscription.query.capability;
		this.pendingRequests.set(requestId, subscription);
		if (subscription.queuedRenewals.length > 0) {
			subscription.events.renewalStarted();
		}
		this.sendOrReconnect({
			type: "subscribe",
			request_id: requestId,
			authorization: subscription.query.capability,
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
		const renewal = subscription.queuedRenewals.shift();
		if (!renewal) return;
		subscription.renewing = renewal;
		subscription.events.renewalStarted();
		this.sendOrReconnect({
			type: "renew",
			live_id: subscription.liveId,
			authorization: renewal.query.capability,
		});
	}

	private disconnected(): void {
		this.ready = false;
		this.cancelStabilityTimer();
		this.pendingRequests.clear();
		this.liveSubscriptions.clear();
		this.detachingLiveIds.clear();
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
		if (liveId) {
			this.reconciler.deactivate(liveId);
			this.liveSubscriptions.delete(liveId);
			this.detachingLiveIds.add(liveId);
			this.send({ type: "unsubscribe", live_id: liveId });
		}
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
			if (refusesInRecovery(subscription)) {
				// As in `renew()`: fail now, rather than connect only to refuse it.
				this.failSubscription(subscription, legacyRecoveryRefused());
				return;
			}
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
		const encoded = encodeClientMessage(message);
		try {
			this.socket.send(encoded);
		} catch {
			// A transport that died while still reporting open can throw.
			return false;
		}
		return true;
	}

	/**
	 * Send a subscribe or renew that a subscription waits on. If the socket
	 * stopped being open without reporting close, retire it, so the reconnect
	 * sends it again instead of the subscription waiting for a heartbeat that
	 * may be off.
	 */
	private sendOrReconnect(
		message: Parameters<typeof encodeClientMessage>[0],
	): void {
		if (!this.send(message)) {
			this.closeSocket(APPLICATION_CLOSE, "connection not open");
		}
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
			// A broken transport can throw here. It is retired either way.
			try {
				if (socket.readyState < SOCKET_CLOSING)
					socket.close(code, reason);
			} catch {}
			const terminate = socket.terminate?.bind(socket);
			if (terminate && socket.readyState < SOCKET_CLOSED) {
				forceCloseTimer = setTimeout(() => {
					forceCloseTimer = undefined;
					try {
						if (socket.readyState < SOCKET_CLOSED) terminate();
					} catch {}
				}, SOCKET_CLOSE_GRACE_MS);
			}
		} finally {
			this.disconnected();
		}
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

/** Whether recovery requires an envelope and the capability held is legacy. */
function refusesInRecovery(subscription: ManagedSubscription): boolean {
	return (
		subscription.sessionRecovery?.requireEnvelope === true &&
		!isEnvelopeCapability(subscription.query.capability)
	);
}

function legacyRecoveryRefused(): ConnectionCoordinatorError {
	return new ConnectionCoordinatorError(
		"authorization_failed",
		false,
		"Realtime does not recover a subscription on an envelope with the legacy secret",
	);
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
