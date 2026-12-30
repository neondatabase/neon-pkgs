import { afterEach, describe, expect, it, vi } from "vitest";

import { defined } from "../../defined.test-helpers.js";
import { REALTIME_CLIENT_VERSION } from "../../usage-metadata.js";
import { createClientEventSink } from "../diagnostics.js";
import type { ReconciliationTarget } from "../reconciliation/reconciler.js";
import type { WebSocketLike } from "../types.js";
import {
	type ConnectionCallbacks,
	ConnectionCoordinator,
	ConnectionCoordinatorError,
	type ConnectionCoordinatorOptions,
	PRECONNECT_IDLE_MS,
} from "./coordinator.js";

type FakeWebSocketListener =
	| (() => void)
	| ((event: { readonly data: unknown }) => void);

class FakeWebSocket implements WebSocketLike {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: FakeWebSocket[] = [];
	readyState = FakeWebSocket.CONNECTING;
	readonly wireMessages: Record<string, unknown>[] = [];
	get sent(): Record<string, unknown>[] {
		return this.wireMessages.filter(
			(message) => message.type !== "client_info",
		);
	}
	readonly protocols: string | string[];
	onSend?: (message: Record<string, unknown>) => void;
	onClose?: () => void;
	emitCloseOnClose = true;
	private readonly listeners = new Map<string, Set<FakeWebSocketListener>>();

	constructor(_url: string, protocols: string | string[]) {
		this.protocols = protocols;
		FakeWebSocket.instances.push(this);
	}

	addEventListener(type: "open", listener: () => void): void;
	addEventListener(
		type: "message",
		listener: (event: { readonly data: unknown }) => void,
	): void;
	addEventListener(type: "close", listener: () => void): void;
	addEventListener(type: "error", listener: () => void): void;
	addEventListener(type: string, listener: FakeWebSocketListener): void {
		const listeners = this.listeners.get(type) ?? new Set();
		listeners.add(listener);
		this.listeners.set(type, listeners);
	}

	send(data: string): void {
		const message = JSON.parse(data) as Record<string, unknown>;
		this.wireMessages.push(message);
		this.onSend?.(message);
	}

	close(): void {
		if (this.readyState >= FakeWebSocket.CLOSING) return;
		this.onClose?.();
		this.readyState = FakeWebSocket.CLOSING;
		if (this.emitCloseOnClose) {
			this.readyState = FakeWebSocket.CLOSED;
			this.emit("close", {});
		}
	}

	terminate(): void {
		this.readyState = FakeWebSocket.CLOSED;
		this.emit("close", {});
	}

	open(): void {
		this.readyState = FakeWebSocket.OPEN;
		this.emit("open", {});
	}

	receive(value: object): void {
		this.emit("message", { data: JSON.stringify(value) });
	}

	disconnect(): void {
		this.readyState = FakeWebSocket.CLOSED;
		this.emit("close", {});
	}

	error(): void {
		this.emit("error", {});
	}

	private emit(type: string, event: unknown): void {
		for (const listener of this.listeners.get(type) ?? []) {
			(listener as (value: unknown) => void)(event);
		}
	}
}

afterEach(() => {
	FakeWebSocket.instances = [];
	vi.useRealTimers();
});

describe("ConnectionCoordinator", () => {
	it.each([
		"durable_streams",
		"tanstack_db",
	] as const)("identifies the %s wrapper before admission", (wrapper) => {
		const coordinator = createCoordinator({ wrapper });
		coordinator.subscribe({ capability: "token" }, target());
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		expect(
			JSON.parse(String(socket.wireMessages[0]?.metadata)),
		).toMatchObject({ sdk: "javascript", wrapper });
		expect(socket.wireMessages[1]?.type).toBe("subscribe");
		coordinator.close();
	});

	it("recovers from a handshake error without waiting for a close event", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const first = defined(FakeWebSocket.instances[0]);
		first.emitCloseOnClose = false;
		first.onClose = () => first.error();
		const close = vi.spyOn(first, "close");

		first.error();

		expect(close).toHaveBeenCalledTimes(1);
		expect(callbacks.connecting).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		const second = admit();
		// A late close/error from the retired socket cannot retire its replacement.
		first.disconnect();
		first.error();
		expect(callbacks.connecting).toHaveBeenCalledTimes(1);
		expect(callbacks.admitted).toHaveBeenCalledTimes(1);
		expect(callbacks.failed).not.toHaveBeenCalled();
		expect(second.readyState).toBe(FakeWebSocket.OPEN);
		coordinator.close();
	});

	it.each([
		"connecting",
		"admitted",
	])("reconnects after a %s socket emits an error synchronously from close", async (state) => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const first = defined(FakeWebSocket.instances[0]);
		if (state === "admitted") admit();
		// Node's WebSocket can emit error before close updates readyState.
		first.onClose = () => first.error();
		const close = vi.spyOn(first, "close");

		first.error();

		expect(close).toHaveBeenCalledTimes(1);
		expect(callbacks.connecting).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		const second = admit();
		expect(second.sent).toEqual([
			expect.objectContaining({
				type: "subscribe",
				authorization: "token",
			}),
		]);
		expect(callbacks.admitted).toHaveBeenCalledTimes(
			state === "admitted" ? 2 : 1,
		);
		expect(callbacks.failed).not.toHaveBeenCalled();
		coordinator.close();
		expect(second.readyState).toBe(FakeWebSocket.CLOSED);
	});

	it.each([
		"connecting",
		"admitted",
	])("closes a %s socket without reconnecting when close emits a synchronous error", async (state) => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		if (state === "admitted") admit();
		socket.onClose = () => socket.error();
		const close = vi.spyOn(socket, "close");

		coordinator.close();

		expect(close).toHaveBeenCalledTimes(1);
		expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(callbacks.failed).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("force-closes a socket whose peer does not finish the close handshake", async () => {
		vi.useFakeTimers();
		const coordinator = createCoordinator();
		coordinator.subscribe({ capability: "token" }, target());
		const socket = defined(FakeWebSocket.instances[0]);
		socket.emitCloseOnClose = false;
		const terminate = vi.spyOn(socket, "terminate");

		coordinator.close();

		expect(socket.readyState).toBe(FakeWebSocket.CLOSING);
		await vi.advanceTimersByTimeAsync(999);
		expect(terminate).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(terminate).toHaveBeenCalledOnce();
		expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("logs connection recovery once per multiplexed connection", async () => {
		vi.useFakeTimers();
		const entries: Array<{ event: string; subscriptionId?: string }> = [];
		const coordinator = createCoordinator({
			events: createClientEventSink({
				logLevel: "debug",
				logger: (entry) => entries.push(entry),
			}),
		});
		coordinator.subscribe({ capability: "one" }, target());
		coordinator.subscribe({ capability: "two" }, target());
		const first = admit();

		first.disconnect();
		await vi.runAllTicks();
		expect(
			entries.filter((entry) => entry.event === "connection_lost"),
		).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		await vi.runAllTicks();

		expect(
			entries.filter((entry) => entry.event === "connection_recovered"),
		).toHaveLength(1);
		expect(entries).toContainEqual(
			expect.objectContaining({
				event: "connection_reconnect_scheduled",
			}),
		);
	});

	it("reports query expiry", async () => {
		const entries: Array<{ event: string }> = [];
		const coordinator = createCoordinator({
			events: createClientEventSink({
				logLevel: "warn",
				logger: (entry) => entries.push(entry),
			}),
		});
		coordinator.subscribe({ capability: "one" }, target());
		const first = admit();
		first.receive({
			type: "subscription_error",
			live_id: "41",
			code: "authorization_expired",
			message: "expired",
		});

		await Promise.resolve();

		expect(entries.map((entry) => entry.event)).toEqual(["query_expired"]);
	});

	it("negotiates v2 and identifies the client before subscribing", () => {
		const callbacks = target();
		const coordinator = createCoordinator();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		expect(socket.protocols).toBe("neon.realtime.v4");
		socket.open();
		expect(socket.sent).toEqual([]);
		socket.receive({ type: "ready" });
		expect(socket.wireMessages).toEqual([
			{
				type: "client_info",
				metadata: `{"sdk":"javascript","release_line":"0.2","version":"${REALTIME_CLIENT_VERSION}"}`,
			},
			{
				type: "subscribe",
				request_id: "1",
				authorization: "token",
			},
		]);
		expect(socket.sent[0]).toEqual({
			type: "subscribe",
			request_id: "1",
			authorization: "token",
		});
		socket.receive({
			type: "subscribed",
			request_id: "1",
			live_id: "41",
			epoch: "1",
			first_sequence: "1",
			columns: [
				{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
			],
		});
		expect(callbacks.admitted).toHaveBeenCalledWith([
			{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
		]);
	});

	it("reports client warnings outside diagnostics and deduplicates them across reconnects", async () => {
		vi.useFakeTimers();
		const logger = vi.fn();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {
				throw new Error("broken console");
			});
		const callbacks = target();
		const coordinator = createCoordinator({
			events: createClientEventSink({ logLevel: "silent", logger }),
		});
		coordinator.subscribe({ capability: "token" }, callbacks);
		const first = admit();
		first.receive({
			type: "client_warning",
			code: "client_too_old",
			message:
				"This Realtime client is too old and may stop working. Upgrade @neon/realtime to version 0.2.0 or newer.",
		});
		expect(consoleError).toHaveBeenCalledWith(
			"[Neon Realtime] This Realtime client is too old and may stop working. Upgrade @neon/realtime to version 0.2.0 or newer.",
		);
		expect(first.readyState).toBe(FakeWebSocket.OPEN);
		expect(callbacks.admitted).toHaveBeenCalledOnce();

		first.disconnect();
		await vi.advanceTimersByTimeAsync(1);
		const second = admit();
		second.receive({
			type: "client_warning",
			code: "client_too_old",
			message:
				"This Realtime client is too old and may stop working. Upgrade @neon/realtime to version 0.2.0 or newer.",
		});

		expect(consoleError).toHaveBeenCalledOnce();
		expect(logger).not.toHaveBeenCalled();
		expect(second.readyState).toBe(FakeWebSocket.OPEN);
		expect(callbacks.admitted).toHaveBeenCalledTimes(2);
	});

	it("serializes overlapping renewals so the newest capability wins", async () => {
		const coordinator = createCoordinator();
		const handle = coordinator.subscribe(
			{ capability: "initial" },
			target(),
		);
		const socket = admit();
		const first = handle.renew({ capability: "next" });
		const second = handle.renew({ capability: "newest" });
		expect(socket.sent.at(-1)).toEqual({
			type: "renew",
			live_id: "41",
			authorization: "next",
		});
		socket.receive({ type: "renewed", live_id: "41" });
		await first;
		expect(socket.sent.at(-1)).toEqual({
			type: "renew",
			live_id: "41",
			authorization: "newest",
		});
		socket.receive({ type: "renewed", live_id: "41" });
		await second;
	});

	it("ignores a pending renewal acknowledgement after unsubscribe", async () => {
		const coordinator = createCoordinator();
		const closing = coordinator.subscribe({ capability: "one" }, target());
		const socket = admit();
		const healthy = target();
		const remaining = coordinator.subscribe({ capability: "two" }, healthy);
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});

		const renewal = closing.renew({ capability: "new-one" });
		expect(socket.sent.at(-1)).toMatchObject({
			type: "renew",
			live_id: "41",
		});
		closing.unsubscribe();
		await expect(renewal).rejects.toThrow(
			"Live-query subscription is closed",
		);
		// The renewal was sent first, so its reply can precede the detach acknowledgement.
		socket.receive({ type: "renewed", live_id: "41" });
		socket.receive({ type: "unsubscribed", live_id: "41" });

		expect(healthy.failed).not.toHaveBeenCalled();
		expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		const remainingRenewal = remaining.renew({ capability: "new-two" });
		socket.receive({ type: "renewed", live_id: "42" });
		await expect(remainingRenewal).resolves.toBeUndefined();
		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			live_id: "42",
			epoch: "1",
			baseline_sync_attempt: "1",
			mvcc: { xmin: "1", xmax: "2", xip: [] },
		});
		socket.receive({
			type: "baseline_sync_end",
			live_id: "42",
			epoch: "1",
			baseline_sync_attempt: "1",
			batch_count: 0,
		});
		expect(healthy.reconciliation.caughtUp).toHaveBeenCalledOnce();
		coordinator.close();
	});

	it("reconnects and resubscribes with the newest sealed query", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		const events: string[] = [];
		const coordinator = createCoordinator({
			events: createClientEventSink({
				logLevel: "debug",
				logger: (entry) => events.push(entry.event),
			}),
		});
		const handle = coordinator.subscribe(
			{ capability: "initial" },
			callbacks,
		);
		const first = admit();
		const renewal = handle.renew({ capability: "newest" });
		first.disconnect();
		expect(callbacks.connecting).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		expect(second.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: "newest",
		});
		second.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});
		await renewal;
		await vi.runAllTicks();
		expect(
			second.sent.filter((message) => message.type === "renew"),
		).toEqual([]);
		expect(events.filter((event) => event.includes("renew"))).toEqual([
			"subscription_renewal_started",
			"subscription_renewed",
		]);
	});

	it("coalesces queued renewals while disconnected", async () => {
		vi.useFakeTimers();
		const coordinator = createCoordinator();
		const handle = coordinator.subscribe(
			{ capability: "initial" },
			target(),
		);
		admit().disconnect();

		const superseded = handle.renew({ capability: "next" });
		const supersededResult =
			expect(superseded).rejects.toThrow("superseded");
		const newest = handle.renew({ capability: "newest" });
		await supersededResult;
		await vi.advanceTimersByTimeAsync(1);
		const socket = defined(FakeWebSocket.instances[1]);
		socket.open();
		socket.receive({ type: "ready" });
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: "newest",
		});
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});
		await expect(newest).resolves.toBeUndefined();
	});

	it("contains a subscription rejection and keeps other subscriptions usable", () => {
		const rejected = target();
		const accepted = target();
		const coordinator = createCoordinator();
		coordinator.subscribe({ capability: "bad" }, rejected);
		coordinator.subscribe({ capability: "good" }, accepted);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		socket.receive({
			type: "subscribe_rejected",
			request_id: "1",
			code: "authorization_failed",
			message: "invalid",
			sqlstate: "42601",
		});
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});
		expect(rejected.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "authorization_failed",
				retryable: false,
				sqlState: "42601",
			}),
		);
		expect(accepted.admitted).toHaveBeenCalledOnce();
	});

	it("suspends an expired subscription until it receives a replacement", async () => {
		const callbacks = target();
		const coordinator = createCoordinator();
		const handle = coordinator.subscribe(
			{ capability: "expired" },
			callbacks,
		);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		socket.receive({
			type: "subscribe_rejected",
			request_id: "1",
			code: "authorization_expired",
			message: "expired",
		});
		expect(callbacks.queryUnavailable).toHaveBeenCalledOnce();
		expect(callbacks.connecting).not.toHaveBeenCalled();
		expect(callbacks.failed).not.toHaveBeenCalled();

		const renewal = handle.renew({ capability: "replacement" });
		expect(callbacks.connecting).toHaveBeenCalledOnce();
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: "replacement",
		});
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});

		await expect(renewal).resolves.toBeUndefined();
		expect(callbacks.admitted).toHaveBeenCalledOnce();
	});

	it("resubscribes with a queued replacement when the active capability expires", async () => {
		const callbacks = target();
		const events: string[] = [];
		const coordinator = createCoordinator({
			events: createClientEventSink({
				logLevel: "debug",
				logger: (entry) => events.push(entry.event),
			}),
		});
		const handle = coordinator.subscribe(
			{ capability: "initial" },
			callbacks,
		);
		const socket = admit();

		const renewal = handle.renew({ capability: "replacement" });
		expect(socket.sent.at(-1)).toEqual({
			type: "renew",
			live_id: "41",
			authorization: "replacement",
		});
		socket.receive({
			type: "subscription_error",
			live_id: "41",
			code: "authorization_expired",
			message: "expired",
		});

		expect(callbacks.queryUnavailable).toHaveBeenCalledOnce();
		expect(callbacks.connecting).toHaveBeenCalledOnce();
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: "replacement",
		});
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});

		await expect(renewal).resolves.toBeUndefined();
		await Promise.resolve();
		expect(callbacks.failed).not.toHaveBeenCalled();
		expect(events.filter((event) => event.includes("renew"))).toEqual([
			"subscription_renewal_started",
			"subscription_renewed",
		]);
	});

	it("waits for a newer replacement when a replacement has also expired", async () => {
		const callbacks = target();
		const coordinator = createCoordinator();
		const handle = coordinator.subscribe(
			{ capability: "initial" },
			callbacks,
		);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		socket.receive({
			type: "subscribe_rejected",
			request_id: "1",
			code: "authorization_expired",
			message: "expired",
		});

		const expiredRenewal = handle.renew({ capability: "also-expired" });
		socket.receive({
			type: "subscribe_rejected",
			request_id: "2",
			code: "authorization_expired",
			message: "expired again",
		});
		await expect(expiredRenewal).rejects.toMatchObject({
			code: "authorization_expired",
		});
		expect(socket.sent).toHaveLength(2);

		const freshRenewal = handle.renew({ capability: "fresh" });
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "3",
			authorization: "fresh",
		});
		socket.receive({
			type: "subscribed",
			request_id: "3",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});
		await expect(freshRenewal).resolves.toBeUndefined();
	});

	it("reports one connection incident for a malformed message", async () => {
		const firstCallbacks = target();
		const secondCallbacks = target();
		const events: string[] = [];
		const coordinator = createCoordinator({
			events: createClientEventSink({
				logLevel: "error",
				logger: (entry) => events.push(entry.event),
			}),
		});
		coordinator.subscribe({ capability: "one" }, firstCallbacks);
		coordinator.subscribe({ capability: "two" }, secondCallbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready", unexpected: true });
		for (const callbacks of [firstCallbacks, secondCallbacks]) {
			expect(callbacks.failed).toHaveBeenCalledWith(
				expect.objectContaining({
					code: "protocol_error",
				}),
			);
		}
		await Promise.resolve();
		expect(events).toEqual(["connection_failed"]);
	});

	it("fails a subscription created after a terminal connection failure", () => {
		const coordinator = createCoordinator();
		const first = target();
		coordinator.subscribe({ capability: "one" }, first);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		socket.receive({
			type: "connection_error",
			code: "invalid_payload",
			message: "connection cannot recover",
		});
		expect(first.failed).toHaveBeenCalledOnce();

		const second = target();
		coordinator.subscribe({ capability: "two" }, second);

		expect(second.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "invalid_payload",
				message: "connection cannot recover",
				retryable: false,
			}),
		);
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	describe("server-reported protocol_error", () => {
		const protocolError = {
			type: "connection_error",
			code: "protocol_error",
			message: "unknown live ID",
		} as const;

		/** Send a renew the server leaves unanswered, as a late one would be. */
		function renewUnanswered(
			handle: ReturnType<ConnectionCoordinator["subscribe"]>,
			capability: string,
		): void {
			void handle.renew({ capability }).catch(() => undefined);
		}

		/** Open the newest socket and admit each subscribe as 41, 42, ... */
		function admitEach(): FakeWebSocket {
			const socket = defined(FakeWebSocket.instances.at(-1));
			socket.open();
			socket.receive({ type: "ready" });
			let liveId = 41;
			for (const request of socket.sent.filter(
				(message) => message.type === "subscribe",
			)) {
				socket.receive({
					type: "subscribed",
					request_id: request.request_id,
					live_id: String(liveId++),
					epoch: "1",
					first_sequence: "1",
					columns: [],
				});
			}
			return socket;
		}

		it("reconnects once while a renew is unanswered and resubscribes every active subscription", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const callbacks = [target(), target()] as const;
			try {
				const handle = coordinator.subscribe(
					{ capability: "one" },
					callbacks[0],
				);
				coordinator.subscribe({ capability: "two" }, callbacks[1]);
				const first = admit();
				renewUnanswered(handle, "one-replacement");
				expect(first.sent.at(-1)).toMatchObject({ type: "renew" });
				first.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);

				expect(FakeWebSocket.instances).toHaveLength(2);
				const second = defined(FakeWebSocket.instances[1]);
				second.open();
				second.receive({ type: "ready" });
				expect(
					second.sent.filter(
						(message) => message.type === "subscribe",
					),
				).toEqual([
					expect.objectContaining({
						authorization: "one-replacement",
					}),
					expect.objectContaining({ authorization: "two" }),
				]);
				for (const callback of callbacks) {
					expect(callback.connecting).toHaveBeenCalledOnce();
					expect(callback.failed).not.toHaveBeenCalled();
				}
			} finally {
				coordinator.close();
			}
		});

		it("fails the connection when no renew or unsubscribe is awaiting a reply", () => {
			const coordinator = createCoordinator();
			const callbacks = target();
			try {
				coordinator.subscribe({ capability: "token" }, callbacks);
				admit().receive(protocolError);

				expect(FakeWebSocket.instances).toHaveLength(1);
				expect(callbacks.failed).toHaveBeenCalledWith(
					expect.objectContaining({
						code: "protocol_error",
						retryable: false,
					}),
				);
			} finally {
				coordinator.close();
			}
		});

		it("fails a fault that repeats before Realtime answers a renew, even after the connection was stable", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const callbacks = target();
			try {
				const handle = coordinator.subscribe(
					{ capability: "token" },
					callbacks,
				);
				const first = admit();
				renewUnanswered(handle, "second");
				first.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);
				const second = admit();
				// Past the reconnect stability window (30 ms here).
				await vi.advanceTimersByTimeAsync(60);
				renewUnanswered(handle, "third");
				second.receive(protocolError);
				await vi.advanceTimersByTimeAsync(30);

				expect(FakeWebSocket.instances).toHaveLength(2);
				expect(callbacks.failed).toHaveBeenCalledWith(
					expect.objectContaining({
						code: "protocol_error",
						retryable: false,
					}),
				);
			} finally {
				coordinator.close();
			}
		});

		it("reconnects again once Realtime has answered a renew", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const callbacks = target();
			try {
				const handle = coordinator.subscribe(
					{ capability: "token" },
					callbacks,
				);
				const first = admit();
				renewUnanswered(handle, "second");
				first.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);
				const second = admit();
				const answered = handle.renew({ capability: "third" });
				second.receive({ type: "renewed", live_id: "41" });
				await expect(answered).resolves.toBeUndefined();
				renewUnanswered(handle, "fourth");
				second.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);

				expect(FakeWebSocket.instances).toHaveLength(3);
				expect(callbacks.failed).not.toHaveBeenCalled();
			} finally {
				coordinator.close();
			}
		});

		it("fails the connection once Realtime has answered every renew", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const callbacks = target();
			try {
				const handle = coordinator.subscribe(
					{ capability: "token" },
					callbacks,
				);
				const socket = admit();
				const answered = handle.renew({ capability: "second" });
				socket.receive({ type: "renewed", live_id: "41" });
				await expect(answered).resolves.toBeUndefined();
				socket.receive(protocolError);

				expect(FakeWebSocket.instances).toHaveLength(1);
				expect(callbacks.failed).toHaveBeenCalledWith(
					expect.objectContaining({ code: "protocol_error" }),
				);
			} finally {
				coordinator.close();
			}
		});

		it("counts a renew answered before send() returns", () => {
			const coordinator = createCoordinator();
			const callbacks = target();
			try {
				const handle = coordinator.subscribe(
					{ capability: "token" },
					callbacks,
				);
				const socket = admit();
				socket.onSend = (message) => {
					if (message.type === "renew")
						socket.receive({ type: "renewed", live_id: "41" });
				};
				void handle.renew({ capability: "second" });
				socket.receive(protocolError);

				expect(FakeWebSocket.instances).toHaveLength(1);
				expect(callbacks.failed).toHaveBeenCalledWith(
					expect.objectContaining({ code: "protocol_error" }),
				);
			} finally {
				coordinator.close();
			}
		});

		it("does not re-arm the retry when Realtime rejects a renewal", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const callbacks = [target(), target()] as const;
			try {
				const first = coordinator.subscribe(
					{ capability: "one" },
					callbacks[0],
				);
				const second = coordinator.subscribe(
					{ capability: "two" },
					callbacks[1],
				);
				const initial = admitEach();
				renewUnanswered(first, "one-b");
				initial.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);
				const socket = admitEach();
				renewUnanswered(first, "one-c");
				socket.receive({
					type: "subscription_error",
					live_id: "41",
					code: "renewal_failed",
					message: "renewal failed",
				});
				renewUnanswered(second, "two-b");
				socket.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);

				expect(FakeWebSocket.instances).toHaveLength(2);
				expect(callbacks[1].failed).toHaveBeenCalledWith(
					expect.objectContaining({ code: "protocol_error" }),
				);
			} finally {
				coordinator.close();
			}
		});

		it("reconnects for an unanswered unsubscribe, and an answered one re-arms the retry", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const kept = target();
			try {
				const keptHandle = coordinator.subscribe(
					{ capability: "kept" },
					kept,
				);
				const firstGone = coordinator.subscribe(
					{ capability: "gone-1" },
					target(),
				);
				const initial = admitEach();
				firstGone.unsubscribe();
				expect(initial.sent.at(-1)).toEqual({
					type: "unsubscribe",
					live_id: "42",
				});
				initial.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);
				expect(FakeWebSocket.instances).toHaveLength(2);

				const secondGone = coordinator.subscribe(
					{ capability: "gone-2" },
					target(),
				);
				const socket = admitEach();
				secondGone.unsubscribe();
				socket.receive({ type: "unsubscribed", live_id: "42" });
				renewUnanswered(keptHandle, "kept-b");
				socket.receive(protocolError);
				await vi.advanceTimersByTimeAsync(1);

				expect(FakeWebSocket.instances).toHaveLength(3);
				expect(kept.failed).not.toHaveBeenCalled();
			} finally {
				coordinator.close();
			}
		});

		it("closes with a short reason, whatever the server's message", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			const callbacks = target();
			try {
				const handle = coordinator.subscribe(
					{ capability: "token" },
					callbacks,
				);
				const socket = admit();
				const reasons: string[] = [];
				const close = socket.close.bind(socket);
				// A browser throws for a close reason over 123 UTF-8 bytes.
				socket.close = (_code?: number, reason = "") => {
					if (new TextEncoder().encode(reason).length > 123)
						throw new SyntaxError("close reason too long");
					reasons.push(reason);
					close();
				};
				renewUnanswered(handle, "second");
				socket.receive({ ...protocolError, message: "x".repeat(200) });
				await vi.advanceTimersByTimeAsync(1);

				expect(reasons).toEqual(["server connection error"]);
				expect(FakeWebSocket.instances).toHaveLength(2);
				expect(callbacks.failed).not.toHaveBeenCalled();
			} finally {
				coordinator.close();
			}
		});

		it("stays terminal when reconnect is disabled", () => {
			const coordinator = createCoordinator({ reconnect: false });
			const callbacks = target();
			try {
				const handle = coordinator.subscribe(
					{ capability: "token" },
					callbacks,
				);
				const socket = admit();
				renewUnanswered(handle, "second");
				socket.receive(protocolError);

				expect(FakeWebSocket.instances).toHaveLength(1);
				expect(callbacks.failed).toHaveBeenCalledWith(
					expect.objectContaining({ code: "protocol_error" }),
				);
			} finally {
				coordinator.close();
			}
		});
	});

	describe("preconnect", () => {
		it("opens the socket before the first subscription, which then uses it", () => {
			const coordinator = createCoordinator();
			coordinator.preconnect();
			expect(FakeWebSocket.instances).toHaveLength(1);
			const socket = defined(FakeWebSocket.instances[0]);
			socket.open();
			socket.receive({ type: "ready" });
			expect(socket.sent).toEqual([]);

			const callbacks = target();
			coordinator.subscribe({ capability: "token" }, callbacks);
			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(socket.sent).toEqual([
				expect.objectContaining({
					type: "subscribe",
					authorization: "token",
				}),
			]);
			coordinator.close();
		});

		it("lets a subscription that starts while the socket connects wait for it", () => {
			const coordinator = createCoordinator();
			coordinator.preconnect();
			coordinator.subscribe({ capability: "token" }, target());
			expect(FakeWebSocket.instances).toHaveLength(1);
			const socket = admit();
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(1);
			coordinator.close();
		});

		it("closes the socket when nothing subscribes in time", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			coordinator.preconnect();
			const socket = defined(FakeWebSocket.instances[0]);
			socket.open();
			socket.receive({ type: "ready" });

			await vi.advanceTimersByTimeAsync(PRECONNECT_IDLE_MS - 1);
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
			await vi.advanceTimersByTimeAsync(1);
			expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
			expect(vi.getTimerCount()).toBe(0);

			// A later subscription opens a socket of its own.
			coordinator.subscribe({ capability: "token" }, target());
			expect(FakeWebSocket.instances).toHaveLength(2);
			coordinator.close();
		});

		it("keeps the socket of a subscription past the idle time", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			coordinator.preconnect();
			const callbacks = target();
			coordinator.subscribe({ capability: "token" }, callbacks);
			const socket = admit();

			await vi.advanceTimersByTimeAsync(PRECONNECT_IDLE_MS * 2);
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
			expect(callbacks.connecting).not.toHaveBeenCalled();
			coordinator.close();
		});

		it("doesn't retry a socket that fails before a subscription", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			coordinator.preconnect();
			defined(FakeWebSocket.instances[0]).error();

			await vi.advanceTimersByTimeAsync(PRECONNECT_IDLE_MS);
			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(vi.getTimerCount()).toBe(0);

			const callbacks = target();
			coordinator.subscribe({ capability: "token" }, callbacks);
			expect(FakeWebSocket.instances).toHaveLength(2);
			admit();
			expect(callbacks.admitted).toHaveBeenCalledOnce();
			coordinator.close();
		});

		it("doesn't retry when the socket can't be created", async () => {
			vi.useFakeTimers();
			let refuse = true;
			const coordinator = createCoordinator({
				webSocketFactory: (url, protocols) => {
					if (refuse) throw new Error("offline");
					return new FakeWebSocket(url, protocols);
				},
			});
			coordinator.preconnect();
			await vi.advanceTimersByTimeAsync(PRECONNECT_IDLE_MS);
			expect(vi.getTimerCount()).toBe(0);

			refuse = false;
			const callbacks = target();
			coordinator.subscribe({ capability: "token" }, callbacks);
			admit();
			expect(callbacks.admitted).toHaveBeenCalledOnce();
			coordinator.close();
		});

		it("does nothing while a subscription is active or after close", async () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			coordinator.subscribe({ capability: "token" }, target());
			const socket = admit();
			coordinator.preconnect();
			await vi.advanceTimersByTimeAsync(PRECONNECT_IDLE_MS);
			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);

			coordinator.close();
			coordinator.preconnect();
			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("stops waiting for a subscription on close", () => {
			vi.useFakeTimers();
			const coordinator = createCoordinator();
			coordinator.preconnect();
			coordinator.close();
			expect(defined(FakeWebSocket.instances[0]).readyState).toBe(
				FakeWebSocket.CLOSED,
			);
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	it("probes an idle ready connection and times it out without inbound activity", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator({
			heartbeat: { idleMs: 20, timeoutMs: 10 },
		});
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = admit();

		await vi.advanceTimersByTimeAsync(19);
		expect(
			socket.sent.filter((message) => message.type === "ping"),
		).toEqual([]);
		socket.receive({ type: "pong", token: "server-activity" });
		await vi.advanceTimersByTimeAsync(19);
		expect(
			socket.sent.filter((message) => message.type === "ping"),
		).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent.at(-1)).toEqual({ type: "ping", token: "c1" });

		await vi.advanceTimersByTimeAsync(10);
		expect(callbacks.connecting).toHaveBeenCalledOnce();
	});

	it("reconnects when a socket stays closing without a close event", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator({
			heartbeat: { idleMs: 20, timeoutMs: 10 },
		});
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = admit();
		expect(callbacks.admitted).toHaveBeenCalledOnce();

		// Something other than the client closes the transport, and the peer
		// never ends the TCP connection, so no close event follows. Node's
		// WebSocket then stays CLOSING.
		socket.emitCloseOnClose = false;
		socket.close();
		expect(socket.readyState).toBe(FakeWebSocket.CLOSING);

		// The probe can't be sent, and the heartbeat times it out like an
		// unanswered one.
		await vi.advanceTimersByTimeAsync(20);
		expect(
			socket.sent.filter((message) => message.type === "ping"),
		).toEqual([]);
		expect(callbacks.connecting).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(10);
		expect(callbacks.connecting).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		const replacement = defined(FakeWebSocket.instances[1]);
		replacement.open();
		replacement.receive({ type: "ready" });
		expect(
			replacement.sent.filter((message) => message.type === "subscribe"),
		).toHaveLength(1);
	});

	it.each([
		["before", 5],
		["after", 25],
	])("retires a socket stuck closing when a subscription connects %s the failed probe", async (_when, subscribeAt) => {
		vi.useFakeTimers();
		const first = target();
		const coordinator = createCoordinator({
			heartbeat: { idleMs: 20, timeoutMs: 10 },
		});
		coordinator.subscribe({ capability: "token" }, first);
		const stuck = admit();
		stuck.emitCloseOnClose = false;
		stuck.close();

		await vi.advanceTimersByTimeAsync(subscribeAt);
		const second = target();
		coordinator.subscribe({ capability: "second" }, second);
		// The stuck socket is retired, not replaced in place: the first
		// subscription goes back to connecting too.
		expect(first.connecting).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		const replacement = defined(FakeWebSocket.instances[1]);
		replacement.open();
		replacement.receive({ type: "ready" });
		expect(
			replacement.sent.filter((message) => message.type === "subscribe"),
		).toHaveLength(2);

		// The stuck socket's heartbeat is gone and can't close the replacement.
		await vi.advanceTimersByTimeAsync(19);
		expect(replacement.readyState).toBe(FakeWebSocket.OPEN);
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("keeps a replacement when the stuck socket's last ping was sent", async () => {
		vi.useFakeTimers();
		const coordinator = createCoordinator({
			heartbeat: { idleMs: 20, timeoutMs: 10 },
		});
		coordinator.subscribe({ capability: "token" }, target());
		const stuck = admit();
		await vi.advanceTimersByTimeAsync(20);
		expect(stuck.sent.at(-1)).toEqual({ type: "ping", token: "c1" });
		stuck.emitCloseOnClose = false;
		stuck.close();

		coordinator.subscribe({ capability: "second" }, target());
		await vi.advanceTimersByTimeAsync(1);
		const replacement = defined(FakeWebSocket.instances[1]);

		// The replacement is still connecting when the probe sent on the stuck
		// socket would have timed out.
		await vi.advanceTimersByTimeAsync(10);
		expect(replacement.readyState).toBe(FakeWebSocket.CONNECTING);
		replacement.open();
		replacement.receive({ type: "ready" });
		expect(
			replacement.sent.filter((message) => message.type === "subscribe"),
		).toHaveLength(2);
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("opens no socket from a connecting callback while a socket is retired", async () => {
		vi.useFakeTimers();
		let factoryCalls = 0;
		const coordinator = createCoordinator({
			webSocketFactory: (url, protocols) => {
				factoryCalls += 1;
				return new FakeWebSocket(url, protocols);
			},
		});
		const first = target();
		let subscribedThird = false;
		first.connecting.mockImplementation(() => {
			if (subscribedThird) return;
			subscribedThird = true;
			coordinator.subscribe({ capability: "third" }, target());
		});
		coordinator.subscribe({ capability: "token" }, first);
		const stuck = admit();
		stuck.emitCloseOnClose = false;
		stuck.close();

		// Retiring the stuck socket tells the first subscription it is
		// connecting, and its listener subscribes a third query. That waits for
		// the reconnect the retirement schedules, rather than opening a socket.
		coordinator.subscribe({ capability: "second" }, target());
		expect(subscribedThird).toBe(true);
		expect(factoryCalls).toBe(1);

		await vi.advanceTimersByTimeAsync(1);
		expect(factoryCalls).toBe(2);
		const replacement = defined(FakeWebSocket.instances[1]);
		replacement.open();
		replacement.receive({ type: "ready" });
		expect(
			replacement.sent.filter((message) => message.type === "subscribe"),
		).toHaveLength(3);
		coordinator.close();
		// Only the retired socket's force-close grace timer is left, and it
		// terminates that socket.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stuck.readyState).toBe(FakeWebSocket.CLOSED);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("doesn't treat a socket that stopped being open as stable", async () => {
		vi.useFakeTimers();
		const coordinator = createCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 1_000,
				stabilityMs: 1_000,
				maxElapsedMs: 10_000,
				random: () => 0,
			},
		});
		coordinator.subscribe({ capability: "token" }, target());
		admit().disconnect();
		await vi.advanceTimersByTimeAsync(50);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		// It stops being open at once, and reports close only after the
		// stability period has passed.
		second.emitCloseOnClose = false;
		second.close();
		await vi.advanceTimersByTimeAsync(1_000);
		second.disconnect();

		// The reconnect episode wasn't reset, so backoff keeps growing.
		await vi.advanceTimersByTimeAsync(99);
		expect(FakeWebSocket.instances).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeWebSocket.instances).toHaveLength(3);
	});

	it("handles an inbound response delivered synchronously from ping", async () => {
		vi.useFakeTimers();
		const coordinator = createCoordinator({
			heartbeat: { idleMs: 20, timeoutMs: 10 },
		});
		coordinator.subscribe({ capability: "token" }, target());
		const socket = defined(FakeWebSocket.instances[0]);
		socket.onSend = (message) => {
			if (message.type === "ping") {
				socket.receive({ type: "pong", token: message.token });
			}
		};
		socket.open();
		socket.receive({ type: "ready" });

		await vi.advanceTimersByTimeAsync(39);
		expect(
			socket.sent.filter((message) => message.type === "ping"),
		).toHaveLength(1);
		expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		await vi.advanceTimersByTimeAsync(1);
		expect(
			socket.sent.filter((message) => message.type === "ping"),
		).toHaveLength(2);
		expect(socket.readyState).toBe(FakeWebSocket.OPEN);
	});

	it("keeps increasing backoff until a reconnected socket is stable", async () => {
		vi.useFakeTimers();
		const coordinator = createCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 1_000,
				stabilityMs: 1_000,
				maxElapsedMs: 10_000,
				random: () => 0,
			},
		});
		coordinator.subscribe({ capability: "token" }, target());
		const first = admit();

		first.disconnect();
		await vi.advanceTimersByTimeAsync(49);
		expect(FakeWebSocket.instances).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });

		await vi.advanceTimersByTimeAsync(999);
		second.disconnect();
		await vi.advanceTimersByTimeAsync(99);
		expect(FakeWebSocket.instances).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		const third = defined(FakeWebSocket.instances[2]);
		third.open();
		third.receive({ type: "ready" });

		await vi.advanceTimersByTimeAsync(1_000);
		third.disconnect();
		await vi.advanceTimersByTimeAsync(49);
		expect(FakeWebSocket.instances).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeWebSocket.instances).toHaveLength(4);
	});

	it("fails subscriptions after the reconnect attempt bound", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator({
			reconnect: {
				baseMs: 2,
				capMs: 2,
				stabilityMs: 1_000,
				maxAttempts: 2,
				maxElapsedMs: 10_000,
				random: () => 0,
			},
		});
		coordinator.subscribe({ capability: "token" }, callbacks);
		admit().disconnect();

		await vi.advanceTimersByTimeAsync(1);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		second.disconnect();
		await vi.advanceTimersByTimeAsync(1);
		const third = defined(FakeWebSocket.instances[2]);
		third.open();
		third.receive({ type: "ready" });
		third.disconnect();

		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "connection_lost",
				retryable: false,
			}),
		);
	});

	it("enforces the reconnect episode elapsed-time bound", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		const coordinator = createCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 100,
				stabilityMs: 1_000,
				maxAttempts: 20,
				maxElapsedMs: 80,
				random: () => 0,
			},
		});
		coordinator.subscribe({ capability: "token" }, callbacks);
		admit().disconnect();

		await vi.advanceTimersByTimeAsync(50);
		expect(FakeWebSocket.instances).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(30);
		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "connection_lost",
			}),
		);
	});

	it("bounds reconnects when the socket factory throws", async () => {
		vi.useFakeTimers();
		const callbacks = target();
		let factoryCalls = 0;
		const coordinator = createCoordinator({
			webSocketFactory: (url, protocols) => {
				factoryCalls += 1;
				if (factoryCalls > 1) throw new Error("socket unavailable");
				return new FakeWebSocket(url, protocols);
			},
			reconnect: {
				baseMs: 2,
				capMs: 2,
				stabilityMs: 1_000,
				maxAttempts: 2,
				maxElapsedMs: 10_000,
				random: () => 0,
			},
		});
		coordinator.subscribe({ capability: "token" }, callbacks);
		admit().disconnect();

		await vi.advanceTimersByTimeAsync(2);
		expect(factoryCalls).toBe(3);
		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "connection_lost",
			}),
		);
	});
});

describe("subscription load-shedding recovery", () => {
	function recoveryCoordinator(
		options: Partial<ConnectionCoordinatorOptions> = {},
	) {
		return createCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 400,
				stabilityMs: 1_000,
				random: () => 0,
			},
			...options,
		});
	}

	function reject(socket: FakeWebSocket, requestId: string) {
		socket.receive({
			type: "subscribe_rejected",
			request_id: requestId,
			code: "backend_unavailable",
			message: "backend unavailable",
		});
	}

	function shed(socket: FakeWebSocket, liveId = "41") {
		socket.receive({
			type: "subscription_error",
			live_id: liveId,
			code: "upstream_cancelled",
			message: "upstream cancelled",
		});
	}

	function accepted(
		socket: FakeWebSocket,
		requestId: string,
		liveId: string,
	) {
		socket.receive({
			type: "subscribed",
			request_id: requestId,
			live_id: liveId,
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});
	}

	function baseline(socket: FakeWebSocket, liveId: string) {
		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			live_id: liveId,
			epoch: "1",
			baseline_sync_attempt: "1",
			mvcc: { xmin: "1", xmax: "2", xip: [] },
		});
		socket.receive({
			type: "baseline_sync_end",
			live_id: liveId,
			epoch: "1",
			baseline_sync_attempt: "1",
			batch_count: 0,
		});
	}

	it("logs each subscription retry with its server code, attempt, and delay", async () => {
		vi.useFakeTimers();
		const logger = vi.fn();
		const coordinator = recoveryCoordinator({
			events: createClientEventSink({ logLevel: "debug", logger }),
		});
		coordinator.subscribe({ capability: "secret-query" }, target());
		const socket = admit();
		shed(socket);
		await vi.advanceTimersByTimeAsync(50);
		reject(socket, "2");
		await vi.runAllTicks();
		const entries = logger.mock.calls
			.map(([entry]) => entry)
			.filter((entry) => entry.event === "subscription_retry_scheduled");
		expect(entries).toEqual([
			expect.objectContaining({
				level: "debug",
				subscriptionId: "s1",
				code: "upstream_cancelled",
				attempt: 1,
				delayMs: 50,
			}),
			expect.objectContaining({
				level: "debug",
				subscriptionId: "s1",
				code: "backend_unavailable",
				attempt: 2,
				delayMs: 100,
			}),
		]);
		expect(JSON.stringify(entries)).not.toContain("secret-query");
		coordinator.close();
	});

	it.each([
		"backend_unavailable",
		"upstream_cancelled",
	])("retries %s on the same socket without disturbing another subscription", async (code) => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const callbacks = target();
		coordinator.subscribe({ capability: "shed" }, callbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		const healthy = target();
		coordinator.subscribe({ capability: "healthy" }, healthy);
		accepted(socket, "2", "42");
		baseline(socket, "42");
		if (code === "backend_unavailable") reject(socket, "1");
		else {
			accepted(socket, "1", "41");
			shed(socket);
		}
		expect(callbacks.failed).not.toHaveBeenCalled();
		expect(callbacks.connecting).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(49);
		expect(socket.sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "3",
			authorization: "shed",
		});
		accepted(socket, "3", "43");
		baseline(socket, "43");
		expect(callbacks.reconciliation.caughtUp).toHaveBeenCalledOnce();
		expect(healthy.connecting).not.toHaveBeenCalled();
		expect(healthy.failed).not.toHaveBeenCalled();
		expect(FakeWebSocket.instances).toHaveLength(1);
		coordinator.close();
	});

	it("does not bypass a subscription delay on socket ready or duplicate its retry", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		coordinator.subscribe({ capability: "token" }, target());
		const socket = admit();
		shed(socket);
		await vi.advanceTimersByTimeAsync(50);
		reject(socket, "2"); // Next subscription attempt is due in 100ms.
		socket.disconnect(); // The socket reconnects in 50ms.
		await vi.advanceTimersByTimeAsync(50);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		expect(second.sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(50);
		expect(second.sent).toEqual([
			{ type: "subscribe", request_id: "3", authorization: "token" },
		]);
		reject(second, "3");
		await vi.advanceTimersByTimeAsync(199);
		expect(second.sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(second.sent).toHaveLength(2);
		coordinator.close();
	});

	it("waits for socket ready when subscription backoff expires first", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		coordinator.subscribe({ capability: "token" }, target());
		const socket = admit();
		shed(socket);
		socket.disconnect();
		await vi.advanceTimersByTimeAsync(500);
		const second = defined(FakeWebSocket.instances[1]);
		expect(second.sent).toEqual([]);
		second.open();
		second.receive({ type: "ready" });
		await vi.advanceTimersByTimeAsync(500);
		expect(second.sent).toEqual([
			{ type: "subscribe", request_id: "2", authorization: "token" },
		]);
		coordinator.close();
	});

	it.each([
		"unsubscribe",
		"close",
	])("cancels pending subscription retries on %s", async (action) => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const handle = coordinator.subscribe({ capability: "token" }, target());
		const socket = admit();
		shed(socket);
		if (action === "unsubscribe") handle.unsubscribe();
		else coordinator.close();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(socket.sent).toHaveLength(1);
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("uses the latest capability and completes an interrupted renewal after readmission", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const handle = coordinator.subscribe({ capability: "old" }, target());
		const socket = admit();
		const renewal = handle.renew({ capability: "new" });
		void renewal.catch(() => undefined);
		shed(socket);
		await vi.advanceTimersByTimeAsync(50);
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: "new",
		});
		accepted(socket, "2", "42");
		await renewal;
		coordinator.close();
	});

	it.each([
		"baseline",
		"upstream_cancelled",
	])("isolates late admission %s frames after the recovery deadline", async (lateFrame) => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 100,
				maxElapsedMs: 200,
				random: () => 0,
			},
		});
		const callbacks = target();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = admit();
		const healthy = target();
		coordinator.subscribe({ capability: "healthy" }, healthy);
		accepted(socket, "2", "42");
		shed(socket);
		await vi.advanceTimersByTimeAsync(50);
		expect(socket.sent.at(-1)).toMatchObject({ request_id: "3" });
		await vi.advanceTimersByTimeAsync(150);
		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "upstream_cancelled",
				retryable: false,
			}),
		);
		accepted(socket, "3", "43");
		expect(socket.sent.at(-1)).toEqual({
			type: "unsubscribe",
			live_id: "43",
		});
		// These frames can already be queued before Unsubscribe reaches the proxy.
		if (lateFrame === "baseline") baseline(socket, "43");
		else shed(socket, "43");
		expect(callbacks.reconciliation.caughtUp).not.toHaveBeenCalled();
		socket.receive({ type: "unsubscribed", live_id: "43" });
		baseline(socket, "42");
		expect(healthy.reconciliation.caughtUp).toHaveBeenCalledOnce();
		expect(healthy.failed).not.toHaveBeenCalled();
		expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		coordinator.close();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not let socket loss count toward stable subscription recovery", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		coordinator.subscribe({ capability: "token" }, target());
		const first = admit();
		shed(first);
		await vi.advanceTimersByTimeAsync(50);
		accepted(first, "2", "42");
		baseline(first, "42");
		await vi.advanceTimersByTimeAsync(500);
		first.disconnect();
		await vi.advanceTimersByTimeAsync(50);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		accepted(second, "3", "43");
		await vi.advanceTimersByTimeAsync(1_000);
		shed(second, "43");
		await vi.advanceTimersByTimeAsync(99);
		expect(second.sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(second.sent).toHaveLength(2);
		coordinator.close();
	});

	it("honors disabled recovery", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator({ reconnect: false });
		const callbacks = target();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = admit();
		shed(socket);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(socket.sent).toHaveLength(1);
		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "upstream_cancelled",
				retryable: false,
			}),
		);
		coordinator.close();
	});

	it("honors the subscription attempt limit without failing its healthy peer", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 100,
				maxAttempts: 1,
				random: () => 0,
			},
		});
		const callbacks = target();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = admit();
		const healthy = target();
		coordinator.subscribe({ capability: "healthy" }, healthy);
		accepted(socket, "2", "42");
		shed(socket);
		await vi.advanceTimersByTimeAsync(50);
		reject(socket, "3");
		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "backend_unavailable",
				retryable: false,
			}),
		);
		expect(healthy.failed).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(socket.sent).toHaveLength(3);
		coordinator.close();
	});

	function overloaded(
		socket: FakeWebSocket,
		type: "subscribe_rejected" | "subscription_error",
		id: string,
		retryAfterMs?: number,
	) {
		const hint =
			retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs };
		const target =
			type === "subscribe_rejected"
				? { request_id: id }
				: { live_id: id };
		socket.receive({
			type,
			...target,
			code: "backend_overloaded",
			message: "backend overloaded",
			sqlstate: "53300",
			...hint,
		});
	}

	it.each([
		"subscribe_rejected",
		"subscription_error",
	] as const)("retries %s(backend_overloaded) after its hint without disturbing another subscription", async (type) => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const callbacks = target();
		coordinator.subscribe({ capability: "shed" }, callbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		const healthy = target();
		coordinator.subscribe({ capability: "healthy" }, healthy);
		accepted(socket, "2", "42");
		baseline(socket, "42");
		if (type === "subscribe_rejected") overloaded(socket, type, "1", 300);
		else {
			accepted(socket, "1", "41");
			overloaded(socket, type, "41", 300);
		}
		expect(callbacks.failed).not.toHaveBeenCalled();
		expect(callbacks.connecting).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(299);
		expect(socket.sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "3",
			authorization: "shed",
		});
		accepted(socket, "3", "43");
		baseline(socket, "43");
		expect(callbacks.reconciliation.caughtUp).toHaveBeenCalledOnce();
		expect(healthy.connecting).not.toHaveBeenCalled();
		expect(healthy.failed).not.toHaveBeenCalled();
		expect(FakeWebSocket.instances).toHaveLength(1);
		coordinator.close();
	});

	it("falls back to exponential backoff when backend_overloaded has no hint", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		coordinator.subscribe({ capability: "token" }, target());
		const socket = admit();
		overloaded(socket, "subscription_error", "41");
		await vi.advanceTimersByTimeAsync(49);
		expect(socket.sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent).toHaveLength(2);
		coordinator.close();
	});

	it("fails an overloaded subscription once when hint-paced retries reach the attempt limit", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator({
			reconnect: {
				baseMs: 100,
				capMs: 100,
				maxAttempts: 1,
				random: () => 0,
			},
		});
		const callbacks = target();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = admit();
		overloaded(socket, "subscription_error", "41", 300);
		await vi.advanceTimersByTimeAsync(300);
		overloaded(socket, "subscribe_rejected", "2", 300);
		expect(callbacks.failed).toHaveBeenCalledOnce();
		expect(callbacks.failed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "backend_overloaded",
				retryable: false,
				sqlState: "53300",
			}),
		);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(socket.sent).toHaveLength(2);
		coordinator.close();
	});

	it("paces a hinted resource_exhausted rejection by its hint", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		coordinator.subscribe({ capability: "token" }, target());
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		socket.receive({
			type: "subscribe_rejected",
			request_id: "1",
			code: "resource_exhausted",
			message: "resource exhausted",
			retry_after_ms: 300,
		});
		await vi.advanceTimersByTimeAsync(299);
		expect(socket.sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent).toHaveLength(2);
		coordinator.close();
	});

	it("waits for the hint after the proxy closes an idle socket", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const callbacks = target();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		overloaded(socket, "subscribe_rejected", "1", 300);
		socket.receive({
			type: "connection_error",
			code: "resource_exhausted",
			message: "resource exhausted",
		});
		// The socket reconnects on its own backoff, possibly to another instance,
		// but the subscription waits for the proxy's hint before resubscribing.
		await vi.advanceTimersByTimeAsync(100);
		const second = defined(FakeWebSocket.instances[1]);
		second.open();
		second.receive({ type: "ready" });
		expect(second.sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(199);
		expect(second.sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(second.sent).toEqual([
			{ type: "subscribe", request_id: "2", authorization: "token" },
		]);
		expect(callbacks.failed).not.toHaveBeenCalled();
		coordinator.close();
	});

	it("retries resource_exhausted rejections with exponential backoff", async () => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const callbacks = target();
		coordinator.subscribe({ capability: "token" }, callbacks);
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		socket.receive({
			type: "subscribe_rejected",
			request_id: "1",
			code: "resource_exhausted",
			message: "resource exhausted",
		});
		expect(callbacks.failed).not.toHaveBeenCalled();
		expect(callbacks.connecting).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(49);
		expect(socket.sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: "token",
		});
		coordinator.close();
	});

	it.each([
		"unsubscribe",
		"close",
	])("cancels a pending hint-paced retry on %s", async (action) => {
		vi.useFakeTimers();
		const coordinator = recoveryCoordinator();
		const handle = coordinator.subscribe({ capability: "token" }, target());
		const socket = admit();
		overloaded(socket, "subscription_error", "41", 300);
		if (action === "unsubscribe") handle.unsubscribe();
		else coordinator.close();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(socket.sent).toHaveLength(1);
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("ConnectionCoordinator capability expiry", () => {
	// Realtime ends a subscription exactly at expiry and then treats a renew
	// or unsubscribe naming its live ID as a protocol violation.
	function issued(capability: string, issuedAt = Date.now()) {
		return { capability, issuedAt, expiresAt: issuedAt + 60_000 };
	}

	function admitRequest(
		socket: FakeWebSocket,
		requestId: string,
		liveId: string,
	): void {
		socket.receive({
			type: "subscribed",
			request_id: requestId,
			live_id: liveId,
			epoch: "1",
			first_sequence: "1",
			columns: [],
		});
	}

	it("resubscribes instead of renewing a capability that expires before the renewal can arrive", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const callbacks = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), callbacks);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(56_000);

			const renewal = handle.renew(issued("replacement"));
			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toEqual([]);
			expect(socket.sent.at(-1)).toEqual({
				type: "subscribe",
				request_id: "2",
				authorization: "replacement",
			});
			expect(callbacks.connecting).toHaveBeenCalledOnce();

			// The new subscription is admitted before Realtime ends the old
			// live ID at expiry; the client expects that error and ignores it.
			admitRequest(socket, "2", "42");
			await expect(renewal).resolves.toBeUndefined();
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(callbacks.queryUnavailable).not.toHaveBeenCalled();
			expect(callbacks.failed).not.toHaveBeenCalled();
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		} finally {
			coordinator.close();
		}
	});

	it("recovers from a renewal that passed the check but reached Realtime after expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const callbacks = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), callbacks);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(40_000);

			const renewal = handle.renew(issued("replacement"));
			expect(socket.sent.at(-1)).toEqual({
				type: "renew",
				live_id: "41",
				authorization: "replacement",
			});
			// The renew was delayed in transit past the old capability's expiry,
			// so Realtime no longer knows live ID 41.
			socket.receive({
				type: "connection_error",
				code: "protocol_error",
				message: "unknown live ID",
			});
			await vi.advanceTimersByTimeAsync(1);

			const second = defined(FakeWebSocket.instances[1]);
			second.open();
			second.receive({ type: "ready" });
			expect(second.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
			admitRequest(
				second,
				defined(second.sent.at(-1)).request_id as string,
				"43",
			);
			await expect(renewal).resolves.toBeUndefined();
			expect(callbacks.failed).not.toHaveBeenCalled();
			expect(second.readyState).toBe(FakeWebSocket.OPEN);
		} finally {
			coordinator.close();
		}
	});

	it("recovers when Realtime ends the live ID before a late renew reaches it", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const callbacks = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), callbacks);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(40_000);
			const renewal = handle.renew(issued("replacement"));
			expect(socket.sent.at(-1)).toMatchObject({ type: "renew" });
			// Realtime expired live ID 41, then read the renew for it.
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
			socket.receive({
				type: "connection_error",
				code: "protocol_error",
				message: "unknown live ID",
			});
			await vi.advanceTimersByTimeAsync(1);

			const second = defined(FakeWebSocket.instances[1]);
			second.open();
			second.receive({ type: "ready" });
			const request = defined(second.sent.at(-1));
			expect(request).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
			let settled = false;
			void renewal.then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(false);
			admitRequest(second, request.request_id as string, "43");
			await expect(renewal).resolves.toBeUndefined();
			expect(callbacks.failed).not.toHaveBeenCalled();
		} finally {
			coordinator.close();
		}
	});

	it("renews in place when the device clock runs ahead", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		// Realtime and the issuer are 56 s behind this device, so every fresh
		// capability looks like it has 4 s left.
		const behind = () => Date.now() - 56_000;
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(
				issued("initial", behind()),
				target(),
			);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(1_000);
			void handle
				.renew(issued("replacement", behind()))
				.catch(() => undefined);

			expect(socket.sent.at(-1)).toEqual({
				type: "renew",
				live_id: "41",
				authorization: "replacement",
			});
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(1);
		} finally {
			coordinator.close();
		}
	});

	it("still resubscribes near expiry when the capabilities carry no issuedAt", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(
				{ capability: "initial", expiresAt: 60_000 },
				target(),
			);
			const socket = admit();
			// A slow refresh returns a replacement with as little time left.
			await vi.advanceTimersByTimeAsync(56_000);
			void handle
				.renew({ capability: "replacement", expiresAt: 60_000 })
				.catch(() => undefined);

			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toEqual([]);
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
		} finally {
			coordinator.close();
		}
	});

	it("still resubscribes after a sleep, even with a cached replacement", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), target());
			const socket = admit();
			// Asleep for 56 s; the replacement was cached before the sleep.
			vi.setSystemTime(Date.now() + 56_000);
			void handle.renew(issued("cached", 0)).catch(() => undefined);

			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toEqual([]);
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "cached",
			});
		} finally {
			coordinator.close();
		}
	});

	it("does not renew after a device sleep that the monotonic clock missed", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), target());
			const socket = admit();
			await vi.advanceTimersByTimeAsync(30_000);
			// Asleep for 40 s: the wall clock advances, timers and the
			// monotonic clock do not.
			vi.setSystemTime(Date.now() + 40_000);

			void handle.renew(issued("replacement")).catch(() => undefined);
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
		} finally {
			coordinator.close();
		}
	});

	it("does not send a renewal queued behind one that crossed a subscription_error", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const callbacks = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), callbacks);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(30_000);
			const inFlight = handle.renew(issued("in flight"));
			void inFlight.catch(() => undefined);
			const queued = handle.renew(issued("queued"));
			expect(socket.sent.at(-1)).toMatchObject({
				type: "renew",
				authorization: "in flight",
			});

			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toHaveLength(1);
			expect(socket.sent.at(-1)).toEqual({
				type: "subscribe",
				request_id: "2",
				authorization: "queued",
			});
			admitRequest(socket, "2", "42");
			await expect(queued).resolves.toBeUndefined();
			expect(callbacks.failed).not.toHaveBeenCalled();
		} finally {
			coordinator.close();
		}
	});

	it("does not unsubscribe a late admission whose pending request failed near expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const failing = target();
		const other = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("pending"), failing);
			const socket = defined(FakeWebSocket.instances[0]);
			socket.open();
			socket.receive({ type: "ready" });
			coordinator.subscribe(issued("other"), other);
			admitRequest(socket, "2", "42");
			// Fail the first subscription while its admission is in flight.
			handle.fail(
				new ConnectionCoordinatorError("parser_error", false, "failed"),
			);
			await vi.advanceTimersByTimeAsync(57_000);
			admitRequest(socket, "1", "41");
			expect(
				socket.sent.filter((message) => message.type === "unsubscribe"),
			).toEqual([]);
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(other.failed).not.toHaveBeenCalled();
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		} finally {
			coordinator.close();
		}
	});

	it("judges a capability received old by its expiry, not its full lifetime", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		const coordinator = createCoordinator();
		try {
			// Server-rendered 52 s before the client subscribed with it.
			const handle = coordinator.subscribe(
				issued("server-rendered", 48_000),
				target(),
			);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(4_000);
			void handle.renew(issued("replacement")).catch(() => undefined);
			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toEqual([]);
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
		} finally {
			coordinator.close();
		}
	});

	it("judges a capability without an issue time by its expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(
				{ capability: "legacy", expiresAt: 60_000 },
				target(),
			);
			const socket = admit();
			await vi.advanceTimersByTimeAsync(56_000);
			void handle.renew(issued("replacement")).catch(() => undefined);
			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toEqual([]);
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: "replacement",
			});
		} finally {
			coordinator.close();
		}
	});

	it("leaves an expiring live ID to end on the server instead of unsubscribing", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const expiring = target();
		const other = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("expiring"), expiring);
			const socket = admit();
			coordinator.subscribe(issued("other"), other);
			await vi.advanceTimersByTimeAsync(57_000);
			admitRequest(socket, "2", "42");

			handle.unsubscribe();
			expect(
				socket.sent.filter((message) => message.type === "unsubscribe"),
			).toEqual([]);
			// Realtime keeps publishing for live ID 41 until it ends it. Those
			// frames are dropped, not treated as naming an unknown live ID.
			socket.receive({
				type: "baseline_sync_start",
				scope: { kind: "all" },
				live_id: "41",
				epoch: "1",
				baseline_sync_attempt: "1",
				mvcc: { xmin: "1", xmax: "2", xip: [] },
			});
			socket.receive({
				type: "baseline_sync_end",
				live_id: "41",
				epoch: "1",
				baseline_sync_attempt: "1",
				batch_count: 0,
			});
			expect(
				expiring.reconciliation.baselineSyncStarted,
			).not.toHaveBeenCalled();
			expect(expiring.reconciliation.caughtUp).not.toHaveBeenCalled();
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(other.failed).not.toHaveBeenCalled();
			expect(expiring.failed).not.toHaveBeenCalled();
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		} finally {
			coordinator.close();
		}
	});

	it("unsubscribes once Realtime accepts a renewal that was in flight when the live ID was left to expire", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const expiring = target();
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), expiring);
			const socket = admit();
			coordinator.subscribe(issued("other"), target());
			await vi.advanceTimersByTimeAsync(40_000);
			void handle.renew(issued("replacement")).catch(() => undefined);
			expect(socket.sent.at(-1)).toMatchObject({ type: "renew" });
			await vi.advanceTimersByTimeAsync(16_000);

			// The held capability has 4 s left, so no unsubscribe yet.
			handle.unsubscribe();
			expect(
				socket.sent.filter((message) => message.type === "unsubscribe"),
			).toEqual([]);
			// Realtime accepted the renewal: it now holds a capability with
			// 44 s left, so the live ID is ended now rather than at its expiry.
			socket.receive({ type: "renewed", live_id: "41" });
			expect(socket.sent.at(-1)).toEqual({
				type: "unsubscribe",
				live_id: "41",
			});
			socket.receive({ type: "unsubscribed", live_id: "41" });
			expect(expiring.failed).not.toHaveBeenCalled();
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		} finally {
			coordinator.close();
		}
	});

	it("leaves the live ID to expire when the renewal in flight expires sooner", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), target());
			const socket = admit();
			coordinator.subscribe(issued("other"), target());
			await vi.advanceTimersByTimeAsync(40_000);
			// A cached replacement that expires at 43 s, before the held one.
			void handle.renew(issued("cached", -17_000)).catch(() => undefined);
			expect(socket.sent.at(-1)).toMatchObject({ type: "renew" });
			await vi.advanceTimersByTimeAsync(4_000);

			handle.unsubscribe();
			socket.receive({ type: "renewed", live_id: "41" });
			expect(
				socket.sent.filter((message) => message.type === "unsubscribe"),
			).toEqual([]);
			expect(socket.readyState).toBe(FakeWebSocket.OPEN);
		} finally {
			coordinator.close();
		}
	});

	it.each([
		"eager",
		"on-demand",
	] as const)("reports an early %s resubscribe after admission without publishing stale readiness", async (mode) => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const entries: Array<{ event: string }> = [];
		const coordinator = createCoordinator({
			events: createClientEventSink({
				logLevel: "debug",
				logger: (entry) => entries.push(entry),
			}),
		});
		try {
			const callbacks = target();
			const handle = coordinator.subscribe(
				issued("initial"),
				callbacks,
				mode,
			);
			const socket = defined(FakeWebSocket.instances[0]);
			socket.open();
			socket.receive({ type: "ready" });
			await vi.advanceTimersByTimeAsync(56_000);
			// Queued until the admission, which arrives with 4 s left.
			const renewal = handle.renew(issued("replacement"));
			admitRequest(socket, "1", "41");
			expect(callbacks.reconciliation.caughtUp).not.toHaveBeenCalled();

			expect(
				socket.sent.filter((message) => message.type === "renew"),
			).toEqual([]);
			expect(socket.sent.at(-1)).toEqual({
				type: "subscribe",
				request_id: "2",
				authorization: "replacement",
				...(mode === "on-demand" ? { mode } : {}),
			});
			// The logger runs after the current task.
			await vi.advanceTimersByTimeAsync(0);
			const events = entries.map((entry) => entry.event);
			expect(events).not.toContain("query_expired");
			expect(
				events.filter(
					(event) =>
						event === "subscription_admitted" ||
						event === "subscription_resubscribed_before_expiry",
				),
			).toEqual([
				"subscription_admitted",
				"subscription_resubscribed_before_expiry",
			]);
			admitRequest(socket, "2", "42");
			await expect(renewal).resolves.toBeUndefined();
			expect(callbacks.reconciliation.caughtUp).toHaveBeenCalledTimes(
				mode === "on-demand" ? 1 : 0,
			);
		} finally {
			coordinator.close();
		}
	});

	it("still unsubscribes a live ID whose capability has time left", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const coordinator = createCoordinator();
		try {
			const handle = coordinator.subscribe(issued("initial"), target());
			const socket = admit();
			coordinator.subscribe(issued("other"), target());
			await vi.advanceTimersByTimeAsync(50_000);

			handle.unsubscribe();
			expect(socket.sent.at(-1)).toEqual({
				type: "unsubscribe",
				live_id: "41",
			});
		} finally {
			coordinator.close();
		}
	});
});

function createCoordinator(
	options: Partial<ConnectionCoordinatorOptions> = {},
): ConnectionCoordinator {
	return new ConnectionCoordinator({
		url: "ws://live.test/v1",
		webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols),
		reconnect: {
			baseMs: 1,
			capMs: 1,
			stabilityMs: 30,
			maxElapsedMs: 1_000,
			random: () => 0,
		},
		heartbeat: false,
		...options,
	});
}

function admit(): FakeWebSocket {
	const socket = defined(FakeWebSocket.instances.at(-1));
	socket.open();
	socket.receive({ type: "ready" });
	const request = defined(
		socket.sent.find((message) => message.type === "subscribe"),
	);
	socket.receive({
		type: "subscribed",
		request_id: request.request_id,
		live_id: "41",
		epoch: "1",
		first_sequence: "1",
		columns: [],
	});
	return socket;
}

function target(): ConnectionCallbacks & {
	admitted: ReturnType<typeof vi.fn>;
	connecting: ReturnType<typeof vi.fn>;
	queryUnavailable: ReturnType<typeof vi.fn>;
	failed: ReturnType<typeof vi.fn>;
} {
	const reconciliation: ReconciliationTarget = {
		baselineSyncStarted: vi.fn(),
		prepare: vi.fn(() => () => {}),
		publishReset: vi.fn(),
		publishBatch: vi.fn(),
		applyProgress: vi.fn(),
		caughtUp: vi.fn(),
		baselineSyncCompleted: vi.fn(),
		resetRequired: vi.fn(),
		decodeFailed: vi.fn(),
	};
	return {
		reconciliation,
		admitted: vi.fn(),
		connecting: vi.fn(),
		queryUnavailable: vi.fn(),
		failed: vi.fn(),
	};
}
