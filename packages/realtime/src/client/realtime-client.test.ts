import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { defined } from "../defined.test-helpers.js";
import { defineParsers } from "./postgres/parsers.js";
import { QueryRefreshController } from "./query-refresh.js";
import {
	createRealtimeClient,
	type MaterializedLiveQuerySubscription,
	type RawLiveQuerySubscription,
	type WebSocketLike,
} from "./realtime-client.js";
import type { SealedLiveQuery } from "./sealed-query.js";

interface MessageRow {
	readonly id: number;
	readonly title: string;
}

const QUERY_FINGERPRINT = "11".repeat(32);
const ROW_KEY = "a".repeat(64);
const ROW_KEY_B = "b".repeat(64);
const ROW_KEY_C = "c".repeat(64);

type FakeWebSocketListener =
	| (() => void)
	| ((event: { readonly data: unknown }) => void);

class FakeWebSocket implements WebSocketLike {
	static instances: FakeWebSocket[] = [];
	static deferClose = false;
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	readonly protocols: string | string[];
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
		this.sent.push(JSON.parse(data));
	}

	close(): void {
		if (this.readyState >= 2) return;
		this.readyState = 2;
		if (!FakeWebSocket.deferClose) this.finishClose();
	}

	finishClose(): void {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit("close", {});
	}

	open(): void {
		this.readyState = 1;
		this.emit("open", {});
	}

	receive(message: object): void {
		this.emit("message", { data: JSON.stringify(message) });
	}

	private emit(type: string, event: unknown): void {
		for (const listener of this.listeners.get(type) ?? []) {
			(listener as (value: unknown) => void)(event);
		}
	}
}

afterEach(() => {
	FakeWebSocket.instances = [];
	FakeWebSocket.deferClose = false;
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("RealtimeClient", () => {
	it("identifies a wrapper on the shared connection", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			wrapper: "durable_streams",
		});
		try {
			client.subscribe(query("one"));
			client.subscribe(query("two"));
			expect(FakeWebSocket.instances).toHaveLength(1);
			const socket = defined(FakeWebSocket.instances[0]);
			socket.open();
			socket.receive({ type: "ready" });
			expect(JSON.parse(String(socket.sent[0]?.metadata)).wrapper).toBe(
				"durable_streams",
			);
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(2);
		} finally {
			client.close();
		}
	});

	it.each([
		true,
		false,
	])("seals the initial query while returning a handle immediately (materialized: %s)", async (materialized) => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		let resolve!: (query: SealedLiveQuery<MessageRow>) => void;
		const seal = vi.fn(
			() =>
				new Promise<SealedLiveQuery<MessageRow>>((done) => {
					resolve = done;
				}),
		);
		const subscription = materialized
			? client.subscribe({
					sealer: { seal },
					initialData: [{ id: 1, title: "preloaded" }],
				})
			: client.subscribe({ sealer: { seal }, materialize: false });
		const updates = vi.fn();
		subscription.onUpdate(updates);
		expect(subscription.getState().status).toBe("connecting");
		expect(FakeWebSocket.instances).toHaveLength(0);
		if (
			materialized &&
			"getSnapshot" in subscription &&
			typeof subscription.getSnapshot === "function"
		)
			expect(subscription.getSnapshot().data).toEqual([
				{ id: 1, title: "preloaded" },
			]);
		await vi.advanceTimersByTimeAsync(0);
		expect(seal).toHaveBeenCalledOnce();
		resolve(query("initial"));
		await vi.advanceTimersByTimeAsync(0);
		const socket = connectAndAdmit();
		baselineSync(socket, "authoritative");
		expect(subscription.getState().status).toBe("live");
		expect(updates).toHaveBeenCalledWith(
			expect.objectContaining({ type: "rows" }),
		);
		if (
			materialized &&
			"getSnapshot" in subscription &&
			typeof subscription.getSnapshot === "function"
		)
			expect(subscription.getSnapshot().data).toEqual([
				{ id: 1, title: "authoritative" },
			]);
		client.close();
	});

	it.each([
		"throw",
		"reject",
		"invalid",
	])("surfaces initial sealing failure through the subscription (%s)", async (failure) => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const cause = new Error("Not authorized");
		const subscription = client.subscribe({
			sealer: {
				seal: () => {
					if (failure === "throw") throw cause;
					return failure === "reject"
						? Promise.reject(cause)
						: Promise.resolve({} as SealedLiveQuery<MessageRow>);
				},
			},
		});
		const listener = vi.fn();
		subscription.onStateChange(listener);
		const waiting = expect(
			subscription.awaitRows(() => false),
		).rejects.toMatchObject({ code: "QUERY_SEAL_FAILED" });
		await vi.advanceTimersByTimeAsync(0);
		await waiting;
		expect(subscription.getState()).toMatchObject({
			status: "error",
			error: { code: "QUERY_SEAL_FAILED", retryable: false },
		});
		expect(listener).toHaveBeenCalledWith(subscription.getState());
		expect(FakeWebSocket.instances).toHaveLength(0);
		client.close();
	});

	it.each([
		"unsubscribe",
		"close",
	])("cancels initial sealing and waiting operations on %s even if transport ignores abort", async (action) => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		let resolve!: (query: SealedLiveQuery<MessageRow>) => void;
		let signal: AbortSignal | undefined;
		const subscription = client.subscribe({
			sealer: {
				seal: (options) => {
					signal = options?.signal;
					return new Promise<SealedLiveQuery<MessageRow>>((done) => {
						resolve = done;
					});
				},
			},
		});
		const rows = expect(
			subscription.awaitRows(() => false),
		).rejects.toThrow(/closed/);
		const txid = expect(subscription.awaitTxId("42")).rejects.toThrow(
			/closed/,
		);
		const renewal = expect(
			subscription.renew(query("replacement")),
		).rejects.toThrow(/closed/);
		await vi.advanceTimersByTimeAsync(0);
		if (action === "close") client.close();
		else subscription.unsubscribe();
		expect(signal?.aborted).toBe(true);
		await Promise.all([rows, txid, renewal]);
		resolve(query("late"));
		await vi.advanceTimersByTimeAsync(0);
		expect(subscription.getState().status).toBe("closed");
		expect(FakeWebSocket.instances).toHaveLength(0);
		client.close();
	});

	it("can enable or stop renewal before the initial seal without starting a second sealing request", async () => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		let resolve!: (query: SealedLiveQuery<MessageRow>) => void;
		const seal = vi.fn(
			() =>
				new Promise<SealedLiveQuery<MessageRow>>((done) => {
					resolve = done;
				}),
		);
		const subscription = client.subscribe({ sealer: { seal } });
		subscription.autoRenew()();
		subscription.autoRenew();
		await vi.advanceTimersByTimeAsync(0);
		expect(seal).toHaveBeenCalledOnce();
		resolve(query("initial"));
		await vi.advanceTimersByTimeAsync(0);
		const socket = connectAndAdmit();
		answerHeartbeats(socket);
		baselineSync(socket, "before");
		seal.mockResolvedValue(query("replacement"));
		await vi.advanceTimersByTimeAsync(40_000);
		expect(seal).toHaveBeenCalledTimes(2);
		expect(
			socket.sent.filter((message) => message.type === "renew").at(-1),
		).toMatchObject({
			type: "renew",
			authorization: query("replacement").capability,
		});
		socket.receive({ type: "renewed", live_id: "41" });
		client.close();
	});

	it("does not call an initial sealer after synchronous unsubscribe", async () => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const seal = vi.fn(async () => query("initial"));
		const subscription = client.subscribe({ sealer: { seal } });
		subscription.unsubscribe();
		await vi.advanceTimersByTimeAsync(0);
		expect(seal).not.toHaveBeenCalled();
		expect(FakeWebSocket.instances).toHaveLength(0);
		client.close();
	});

	it.each([
		["a partial refresh", true, false],
		["a partial refresh", true, true],
		["an ordinary tick", false, false],
		["an ordinary tick", false, true],
	])("abandons %s whose parser closes the transport (round: %s, then throws: %s)", (_name, round, throws) => {
		useFakeWebSocket();
		const tag = "1".repeat(64);
		let socket: FakeWebSocket | undefined;
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			parsers: defineParsers({
				90000: (value: string) => {
					if (value === "disconnect") {
						socket?.close();
						if (throws)
							throw new Error("after the transport closed");
					}
					return value;
				},
			}),
		});
		const subscription = client.subscribe(query("closing parser"));
		socket = defined(FakeWebSocket.instances[0]);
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
			columns: [
				{
					name: "value",
					type_oid: 90000,
					typmod: -1,
					codec: "pg_text",
				},
			],
		});
		const version = { live_id: "41", epoch: "1" };
		const sync = (attempt: string, scope: object, values: string) => {
			socket?.receive({
				type: "baseline_sync_start",
				...version,
				baseline_sync_attempt: attempt,
				scope,
				mvcc: { xmin: "1", xmax: "1", xip: [] },
			});
			socket?.receive({
				type: "baseline_sync_batch",
				...version,
				baseline_sync_attempt: attempt,
				index: 0,
				rows: [
					{ row_key: ROW_KEY, values: [values], segment_tag: tag },
				],
			});
			socket?.receive({
				type: "baseline_sync_end",
				...version,
				baseline_sync_attempt: attempt,
				batch_count: 1,
			});
		};
		sync("1", { kind: "all" }, "old");
		const updates: unknown[] = [];
		subscription.onUpdate((update) => updates.push(update));

		socket.receive({ type: "open", publication_id: "7" });
		socket.receive({
			type: round ? "segments_pending" : "keyed_results",
			publication_id: "7",
			index: 0,
			txids: ["10"],
			targets: [{ ...version, sequence: "1" }],
			...(round
				? {}
				: {
						changes: [
							{
								op: "upsert",
								row_key: ROW_KEY,
								values: ["disconnect"],
								segment_tag: tag,
							},
						],
					}),
		});
		socket.receive({
			type: "commit",
			publication_id: "7",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
		if (round) {
			sync(
				"2",
				{
					kind: "selected",
					selectors: [{ segment_tag: tag }],
					covered: { from_sequence: "1", through_sequence: "1" },
				},
				"disconnect",
			);
		}

		expect(updates).toEqual([]);
		expect(subscription.getSnapshot()).toMatchObject({
			status: "connecting",
			data: [{ value: "old" }],
		});
		client.close();
	});

	it("does not restore stale when an older renewal is superseded", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const sub = client.subscribe(query("initial")),
			socket = connectAndAdmit();
		baselineSync(socket, "initial");
		try {
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(sub.getState().status).toBe("stale");
			const first = sub.renew(query("first"));
			const older = first.catch((error) => error);
			const second = sub.renew(query("second"));
			void second.catch(() => {});
			expect((await older).code).toBe("renewal_superseded");
			expect(sub.getState().status).toBe("connecting");
		} finally {
			client.close();
		}
	});

	it("closes a peer unsubscribed from a reconnect state listener", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const first = client.subscribe(query("first"));
		const socket = connectAndAdmit();
		baselineSync(socket, "first");
		const second = client.subscribe(query("second"));
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [
				{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
				{ name: "title", type_oid: 25, typmod: -1, codec: "pg_text" },
			],
		});
		baselineSync(socket, "second", "42");
		first.onStateChange((state) => {
			if (state.status === "connecting") second.unsubscribe();
		});
		try {
			socket.finishClose();
			expect(second.getState().status).toBe("closed");
		} finally {
			client.close();
		}
	});

	it("closes a new subscription when its creation lets a listener close the client", () => {
		vi.useFakeTimers();
		useFakeWebSocket();
		FakeWebSocket.deferClose = true;
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const first = client.subscribe(query("first"));
		const socket = connectAndAdmit();
		baselineSync(socket, "first");
		// Something outside the client closes the socket, and no close event
		// follows. Subscribing again retires it, which tells the first
		// subscription it is connecting, and its listener closes the client.
		socket.close();
		first.onStateChange((state) => {
			if (state.status === "connecting") client.close();
		});

		expect(() => client.subscribe(query("second"))).toThrow(
			"Realtime client is closed",
		);
		expect(first.getState().status).toBe("closed");
		expect(vi.getTimerCount()).toBe(0);
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("confirms a transaction on a resubscribed query only once its own result shows it", async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0);
		useFakeWebSocket();
		FakeWebSocket.deferClose = true;
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		try {
			const first = client.subscribe(query("first"));
			const stuck = connectAndAdmit();
			baselineSync(stuck, "before");
			let confirmed = false;
			const confirmation = first.awaitTxId("50").then(() => {
				confirmed = true;
			});
			// The socket closes without a close event, then a second query
			// subscribes.
			stuck.close();
			client.subscribe(query("second"));
			await vi.advanceTimersByTimeAsync(5_000);
			const replacement = defined(FakeWebSocket.instances.at(-1));
			expect(replacement).not.toBe(stuck);
			replacement.open();
			replacement.receive({ type: "ready" });

			// Progress is connection-wide. Before the first query is admitted
			// again, it must not confirm that query's transaction.
			replacement.receive({
				type: "progress",
				mvcc: { xmin: "60", xmax: "60", xip: [] },
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(confirmed).toBe(false);
			expect(first.getSnapshot().data).toEqual([
				{ id: 1, title: "before" },
			]);

			const requests = replacement.sent.filter(
				(message) => message.type === "subscribe",
			);
			expect(requests).toHaveLength(2);
			const request = defined(
				requests.find(
					(message) =>
						message.authorization === query("first").capability,
				),
			);
			replacement.receive({
				type: "subscribed",
				request_id: request.request_id,
				live_id: "51",
				epoch: "1",
				first_sequence: "1",
				columns: [
					{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
					{
						name: "title",
						type_oid: 25,
						typmod: -1,
						codec: "pg_text",
					},
				],
			});
			const version = {
				live_id: "51",
				epoch: "1",
				baseline_sync_attempt: "1",
			};
			replacement.receive({
				type: "baseline_sync_start",
				...version,
				scope: { kind: "all" },
				mvcc: { xmin: "60", xmax: "60", xip: [] },
			});
			replacement.receive({
				type: "baseline_sync_batch",
				...version,
				index: 0,
				rows: [{ row_key: ROW_KEY, values: ["1", "after"] }],
			});
			replacement.receive({
				type: "baseline_sync_end",
				...version,
				batch_count: 1,
			});
			await confirmation;
			expect(first.getSnapshot().data).toEqual([
				{ id: 1, title: "after" },
			]);
		} finally {
			client.close();
		}
	});

	it("keeps a newer automatic capability when an older manual renewal completes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const initial = query("initial");
		const manual = { ...query("manual"), expiresAt: 70_000 };
		const automatic = { ...query("automatic"), expiresAt: 80_000 };
		const subscription = client.subscribe(initial);
		const socket = connectAndAdmit();
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			send(data);
			const message = JSON.parse(data);
			if (message.type === "ping")
				socket.receive({ type: "pong", token: message.token });
		};
		const controller = new QueryRefreshController({
			query: initial,
			refreshQuery: async () => automatic,
			renewSubscription: (replacement) => subscription.renew(replacement),
			onRefreshExhausted: vi.fn(),
		});
		try {
			controller.start();
			const pending = controller.replaceSealedQuery(manual);
			await vi.advanceTimersByTimeAsync(50_000);
			expect(controller.currentQuery()).toBe(automatic);
			socket.receive({ type: "renewed", live_id: "41" });
			await pending;
			socket.receive({ type: "renewed", live_id: "41" });
			await vi.advanceTimersByTimeAsync(0);
			expect(controller.currentQuery()).toBe(automatic);
		} finally {
			controller.stop();
			client.close();
		}
	});

	it("does not resubscribe when a stale-state listener unsubscribes", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		client.subscribe(query("sibling"));
		const pending = subscription.renew(query("replacement"));
		const rejected = pending.catch((error) => error);
		subscription.onStateChange((state) => {
			if (state.status === "stale") subscription.unsubscribe();
		});
		try {
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			expect(subscription.getState().status).toBe("closed");
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(2);
			expect((await rejected).message).toBe(
				"Live-query subscription is closed",
			);
		} finally {
			client.close();
		}
	});

	it.each([
		["https://live.test/v1?a=http://b", "wss://live.test/v1?a=http://b"],
		["http://localhost:4000/", "ws://localhost:4000/"],
		["wss://live.test/v1", "wss://live.test/v1"],
	])("opens %s as %s", (url, opened) => {
		const webSocketFactory = vi.fn(
			(socketUrl: string, protocols: string | string[]) =>
				new FakeWebSocket(socketUrl, protocols),
		);
		const client = createRealtimeClient({ url, webSocketFactory });

		client.subscribe(query("socket scheme"));

		expect(webSocketFactory).toHaveBeenCalledExactlyOnceWith(
			opened,
			"neon.realtime.v4",
		);
		client.close();
	});

	it("uses a custom WebSocket factory", () => {
		const webSocketFactory = vi.fn(
			(url: string, protocols: string | string[]) =>
				new FakeWebSocket(url, protocols),
		);
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			webSocketFactory,
		});

		client.subscribe(query("custom socket"));

		expect(webSocketFactory).toHaveBeenCalledOnce();
		expect(webSocketFactory).toHaveBeenCalledWith(
			"ws://live.test/v1",
			"neon.realtime.v4",
		);
		client.close();
	});

	it.each([
		"upstream_cancelled",
		"backend_overloaded",
	])("keeps rows and transaction waits through %s and admission rejection", async (code) => {
		vi.useFakeTimers();
		useFakeWebSocket();
		const random = vi.spyOn(Math, "random").mockReturnValue(0);
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		try {
			const subscription = client.subscribe(query("initial"));
			const socket = connectAndAdmit();
			baselineSync(socket, "before");
			let confirmed = false;
			const confirmation = subscription.awaitTxId("42").then(() => {
				confirmed = true;
			});
			const proof = {
				type: "progress",
				mvcc: { xmin: "43", xmax: "43", xip: [] },
			};
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code,
				message: code,
				...(code === "backend_overloaded"
					? { retry_after_ms: 500 }
					: {}),
			});
			expect(subscription.getSnapshot()).toMatchObject({
				status: "connecting",
				data: [{ id: 1, title: "before" }],
				error: undefined,
			});
			await vi.advanceTimersByTimeAsync(499);
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(1);
			socket.receive(proof);
			await vi.advanceTimersByTimeAsync(1);
			expect(confirmed).toBe(false);
			const retry = defined(socket.sent.at(-1));
			expect(retry).toMatchObject({ type: "subscribe", request_id: "2" });
			socket.receive({
				type: "subscribe_rejected",
				request_id: "2",
				code: "backend_overloaded",
				message: "backend overloaded",
				retry_after_ms: 2_000,
			});
			expect(subscription.getSnapshot()).toMatchObject({
				status: "connecting",
				data: [{ id: 1, title: "before" }],
				error: undefined,
			});
			await vi.advanceTimersByTimeAsync(1_999);
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(1);
			socket.receive({
				type: "subscribed",
				request_id: "3",
				live_id: "42",
				epoch: "1",
				first_sequence: "1",
				columns: [
					{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
					{
						name: "title",
						type_oid: 25,
						typmod: -1,
						codec: "pg_text",
					},
				],
			});
			socket.receive(proof);
			baselineSync(socket, "after", "42");
			expect(subscription.getSnapshot()).toMatchObject({
				status: "live",
				data: [{ id: 1, title: "after" }],
				error: undefined,
			});
			await Promise.resolve();
			expect(confirmed).toBe(false);
			socket.receive(proof);
			await vi.advanceTimersByTimeAsync(0);
			expect(confirmed).toBe(true);
			await confirmation;
			expect(FakeWebSocket.instances).toHaveLength(1);
		} finally {
			client.close();
			random.mockRestore();
			vi.useRealTimers();
		}
	});

	it("emits structured diagnostics without exposing query contents", async () => {
		useFakeWebSocket();
		const entries: unknown[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1?secret=do-not-log",
			logLevel: "debug",
			logger: (entry) => entries.push(entry),
		});
		const subscription = client.subscribe(query("sensitive-capability"));
		const delivered = vi.fn();
		subscription.onChange(() => {
			throw new Error("listener failed");
		});
		subscription.onChange(delivered);

		const socket = connectAndAdmit();
		baselineSync(socket, "sensitive row value");
		await Promise.resolve();

		expect(
			entries.map((entry) => (entry as { event: string }).event),
		).toEqual(
			expect.arrayContaining([
				"subscription_started",
				"connection_attempt_started",
				"connection_ready",
				"subscription_admitted",
				"subscription_baseline_sync_started",
				"subscription_baseline_sync_completed",
				"subscription_live",
				"subscription_listener_failed",
			]),
		);
		expect(delivered).toHaveBeenCalledOnce();
		const serialized = JSON.stringify(entries);
		expect(serialized).not.toContain("sensitive-capability");
		expect(serialized).not.toContain("sensitive row value");
		expect(serialized).not.toContain("do-not-log");
		client.close();
	});

	it("logs only baseline syncs accepted and installed by reconciliation", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
			parsers: defineParsers({
				90000: () => {
					throw new Error("row decoding failed");
				},
			}),
		});
		const subscription = client.subscribe(query("initial"));
		const socket = defined(FakeWebSocket.instances[0]);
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
			columns: [
				{
					name: "value",
					type_oid: 90000,
					typmod: -1,
					codec: "pg_text",
				},
			],
		});
		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "2",
			mvcc: { xmin: "1", xmax: "2", xip: [] },
		});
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
		socket.receive({
			type: "baseline_sync_batch",
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "2",
			index: 0,
			rows: [{ row_key: ROW_KEY, values: ["private-value"] }],
		});
		socket.receive({
			type: "baseline_sync_end",
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "2",
			batch_count: 1,
		});
		await Promise.resolve();

		expect(
			events.filter(
				(event) => event === "subscription_baseline_sync_started",
			),
		).toHaveLength(1);
		expect(events).toContain("subscription_row_decoding_failed");
		expect(events).not.toContain("subscription_baseline_sync_completed");
		expect(subscription.getSnapshot().status).toBe("error");
		client.close();
	});

	it("logs a reset requirement only after its publication commits", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");
		await Promise.resolve();
		events.length = 0;

		socket.receive({ type: "open", publication_id: "reset" });
		socket.receive({
			type: "reset_required",
			publication_id: "reset",
			index: 0,
			targets: [{ live_id: "41", epoch: "2", first_sequence: "1" }],
		});
		await Promise.resolve();
		expect(events).not.toContain("subscription_reset_required");

		socket.receive({
			type: "commit",
			publication_id: "reset",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
		await Promise.resolve();
		expect(events).toContain("subscription_reset_required");
		client.close();
	});

	it("queues baseline-sync completion before reentrant reset listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		subscription.onUpdate(() => subscription.unsubscribe());

		baselineSync(connectAndAdmit(), "value");
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining([
				"subscription_baseline_sync_completed",
				"subscription_unsubscribed",
			]),
		);
		expect(
			events.indexOf("subscription_baseline_sync_completed"),
		).toBeLessThan(events.indexOf("subscription_unsubscribed"));
		client.close();
	});

	it("queues the live diagnostic before reentrant state listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		subscription.onStateChange((state) => {
			if (state.status === "live") client.close();
		});

		baselineSync(connectAndAdmit(), "value");
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining(["subscription_live", "client_closed"]),
		);
		expect(events.indexOf("subscription_live")).toBeLessThan(
			events.indexOf("client_closed"),
		);
	});

	it("queues the failure diagnostic before reentrant state listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		subscription.onStateChange((state) => {
			if (state.status === "error") client.close();
		});
		const socket = connectAndAdmit();

		socket.receive({
			type: "subscription_error",
			live_id: "41",
			code: "baseline_sync_failed",
			message: "snapshot failed",
		});
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining(["subscription_failed", "client_closed"]),
		);
		expect(events.indexOf("subscription_failed")).toBeLessThan(
			events.indexOf("client_closed"),
		);
	});

	it("queues the unsubscribe diagnostic before reentrant state listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		subscription.onStateChange((state) => {
			if (state.status === "closed") client.close();
		});

		subscription.unsubscribe();
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining([
				"subscription_unsubscribed",
				"client_closed",
			]),
		);
		expect(events.indexOf("subscription_unsubscribed")).toBeLessThan(
			events.indexOf("client_closed"),
		);
	});

	it("queues query expiry before reentrant state listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "value");
		await Promise.resolve();
		events.length = 0;
		subscription.onStateChange((state) => {
			if (state.status === "stale") client.close();
		});

		socket.receive({
			type: "subscription_error",
			live_id: "41",
			code: "authorization_expired",
			message: "query unavailable",
		});
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining(["query_expired", "client_closed"]),
		);
		expect(events.indexOf("query_expired")).toBeLessThan(
			events.indexOf("client_closed"),
		);
	});

	it("queues connection loss before reentrant state listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "value");
		await Promise.resolve();
		events.length = 0;
		subscription.onStateChange((state) => {
			if (state.status === "connecting") client.close();
		});

		socket.close();
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining(["connection_lost", "client_closed"]),
		);
		expect(events.indexOf("connection_lost")).toBeLessThan(
			events.indexOf("client_closed"),
		);
	});

	it("queues publication commit before reentrant update listeners", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");
		await Promise.resolve();
		events.length = 0;
		subscription.onUpdate(() => client.close());

		publication(
			socket,
			[{ op: "upsert", row_key: ROW_KEY, values: ["1", "after"] }],
			["42"],
		);
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining([
				"connection_publication_committed",
				"client_closed",
			]),
		);
		expect(events.indexOf("connection_publication_committed")).toBeLessThan(
			events.indexOf("client_closed"),
		);
	});

	it("does not let a logger re-enter subscription admission", async () => {
		useFakeWebSocket();
		let subscription!: MaterializedLiveQuerySubscription<MessageRow>;
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => {
				if (entry.event === "subscription_admitted") {
					subscription.unsubscribe();
				}
			},
		});
		subscription = client.subscribe(query("initial"));

		const socket = connectAndAdmit();
		expect(subscription.getState().status).toBe("connecting");
		await Promise.resolve();

		expect(subscription.getState().status).toBe("closed");
		expect(socket.sent.at(-1)).toMatchObject({
			type: "unsubscribe",
			live_id: "41",
		});
		client.close();
	});

	it("materializes a baseline sync using the subscribed result schema", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		expectTypeOf(subscription).toEqualTypeOf<
			MaterializedLiveQuerySubscription<MessageRow>
		>();
		expect(subscription.getSnapshot()).toEqual({
			status: "connecting",
			error: undefined,
			data: undefined,
		});

		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		expect(socket.protocols).toBe("neon.realtime.v4");
		expect(socket.sent).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "subscribe" }),
			]),
		);
		expect(subscription.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [{ id: 1, title: "before" }],
		});
		client.close();
	});

	it("keeps complete-row replacements live and preserves wire order", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("ordered"));
		const resets: unknown[] = [];
		subscription.onUpdate((update) => {
			if (update.type === "rows") resets.push(update.rows);
		});
		const socket = connectAndAdmit();

		baselineSyncRows(socket, [
			[
				{ row_key: ROW_KEY_C, values: ["3", "third"] },
				{ row_key: ROW_KEY, values: ["1", "first"] },
			],
			[{ row_key: ROW_KEY_B, values: ["2", "second"] }],
		]);
		const states: string[] = [];
		subscription.onStateChange((state) => states.push(state.status));
		expect(subscription.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [
				{ id: 3, title: "third" },
				{ id: 1, title: "first" },
				{ id: 2, title: "second" },
			],
		});

		reset(socket, "2");
		expect(subscription.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [
				{ id: 3, title: "third" },
				{ id: 1, title: "first" },
				{ id: 2, title: "second" },
			],
		});
		expect(states).toEqual([]);
		baselineSyncRows(
			socket,
			[
				[{ row_key: ROW_KEY_B, values: ["2", "second replacement"] }],
				[
					{ row_key: ROW_KEY_C, values: ["3", "third replacement"] },
					{ row_key: ROW_KEY, values: ["1", "first replacement"] },
				],
			],
			"41",
			"2",
		);

		expect(subscription.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [
				{ id: 2, title: "second replacement" },
				{ id: 3, title: "third replacement" },
				{ id: 1, title: "first replacement" },
			],
		});
		expect(states).toEqual([]);
		expect(resets).toEqual([
			[
				{ rowId: ROW_KEY_C, row: { id: 3, title: "third" } },
				{ rowId: ROW_KEY, row: { id: 1, title: "first" } },
				{ rowId: ROW_KEY_B, row: { id: 2, title: "second" } },
			],
			[
				{
					rowId: ROW_KEY_B,
					row: { id: 2, title: "second replacement" },
				},
				{
					rowId: ROW_KEY_C,
					row: { id: 3, title: "third replacement" },
				},
				{
					rowId: ROW_KEY,
					row: { id: 1, title: "first replacement" },
				},
			],
		]);
		client.close();
	});

	it("starts hydrated data while connecting and replaces it atomically", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"), {
			initialData: [{ id: 1, title: "server" }],
		});
		const changes: unknown[] = [];
		subscription.onChange((value) => changes.push(value));
		expect(subscription.getSnapshot()).toMatchObject({
			status: "connecting",
			data: [{ id: 1, title: "server" }],
		});

		const socket = connectAndAdmit();
		baselineSync(socket, "live");

		expect(changes).toHaveLength(1);
		expect(subscription.getSnapshot()).toMatchObject({
			status: "live",
			data: [{ id: 1, title: "live" }],
		});
		client.close();
	});

	it("exposes complete rows and incremental changes through one update stream", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"), {
			materialize: false,
		});
		expectTypeOf(subscription).toEqualTypeOf<
			RawLiveQuerySubscription<MessageRow>
		>();
		expectTypeOf(subscription).not.toHaveProperty("awaitRows");
		const updates: unknown[] = [];
		subscription.onUpdate((update) => updates.push(update));

		const socket = connectAndAdmit();
		baselineSync(socket, "before");
		publication(
			socket,
			[
				{
					op: "upsert",
					row_key: ROW_KEY,
					values: ["1", "after"],
				},
			],
			["42", "43"],
		);

		expect(updates).toEqual([
			{
				type: "rows",
				rows: [{ rowId: ROW_KEY, row: { id: 1, title: "before" } }],
			},
			{
				type: "changes",
				changes: [
					{
						type: "upsert",
						rowId: ROW_KEY,
						row: { id: 1, title: "after" },
					},
				],
				batch: { txids: ["42", "43"] },
			},
		]);
		client.close();
	});

	it("confirms transactions after applying them and remembers early batches", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		const confirmation = subscription.awaitTxId("00042").then(() => {
			expect(subscription.getSnapshot()).toMatchObject({
				data: [{ id: 1, title: "after" }],
			});
		});
		publication(
			socket,
			[
				{
					op: "upsert",
					row_key: ROW_KEY,
					values: ["1", "after"],
				},
			],
			["42"],
		);

		await expect(confirmation).resolves.toBeUndefined();
		await expect(subscription.awaitTxId("42")).resolves.toBeUndefined();
		client.close();
	});

	it.each([
		false,
		true,
	])("confirms no-op progress without row events (raw: %s)", async (raw) => {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = raw
			? client.subscribe(query("initial"), { materialize: false })
			: client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");
		const updates = vi.fn();
		const states = vi.fn();
		subscription.onUpdate(updates);
		subscription.onStateChange(states);
		const confirmation = subscription.awaitTxId("42");
		socket.receive({
			type: "progress",
			mvcc: { xmin: "10", xmax: "100", xip: ["10", "80"] },
		});
		await expect(confirmation).resolves.toBeUndefined();
		await expect(subscription.awaitTxId("70")).resolves.toBeUndefined();
		// A smaller proof cannot erase the earlier evidence for a late waiter.
		socket.receive({
			type: "progress",
			mvcc: { xmin: "10", xmax: "20", xip: ["10"] },
		});
		await expect(subscription.awaitTxId("70")).resolves.toBeUndefined();
		expect(updates).not.toHaveBeenCalled();
		expect(states).not.toHaveBeenCalled();
		await expect(subscription.awaitTxId("80", 1)).rejects.toThrow(
			"Timed out",
		);
		client.close();
	});

	it("requires a post-catch-up progress marker after initial and reset baselines", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		let confirmations = 0;
		const pending = subscription.awaitTxId("42").then(() => {
			confirmations++;
		});
		const proof = {
			type: "progress",
			mvcc: { xmin: "1", xmax: "43", xip: [] },
		};
		socket.receive(proof);
		baselineSync(socket, "baseline");
		await Promise.resolve();
		expect(confirmations).toBe(0);
		socket.receive(proof);
		await pending;
		expect(confirmations).toBe(1);

		reset(socket, "2");
		const afterReset = subscription.awaitTxId("44").then(() => {
			confirmations++;
		});
		const nextProof = {
			type: "progress",
			mvcc: { xmin: "1", xmax: "45", xip: [] },
		};
		socket.receive(nextProof);
		baselineSync(socket, "replacement", "41", "2");
		await Promise.resolve();
		expect(confirmations).toBe(1);
		socket.receive(nextProof);
		await afterReset;
		expect(confirmations).toBe(2);
		client.close();
	});

	it("keeps pending waits through reconnect and accepts only caught-up socket progress", async () => {
		vi.useFakeTimers();
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		try {
			const subscription = client.subscribe(query("initial"));
			const first = connectAndAdmit();
			baselineSync(first, "before");
			let confirmed = false;
			const confirmation = subscription.awaitTxId("42").then(() => {
				confirmed = true;
				expect(subscription.getSnapshot()).toMatchObject({
					status: "live",
					data: [{ id: 1, title: "after" }],
				});
			});
			const proof = {
				type: "progress",
				mvcc: { xmin: "43", xmax: "43", xip: [] },
			};
			first.close();
			expect(subscription.getState().status).toBe("connecting");
			first.receive(proof);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(FakeWebSocket.instances).toHaveLength(2);
			const second = connectAndAdmit();
			second.receive(proof);
			await Promise.resolve();
			expect(confirmed).toBe(false);

			baselineSync(second, "after");
			// Reused live IDs must not let a message from the old socket confirm.
			first.receive(proof);
			await Promise.resolve();
			expect(confirmed).toBe(false);
			second.receive(proof);
			await confirmation;
			await expect(subscription.awaitTxId("42")).resolves.toBeUndefined();
		} finally {
			client.close();
		}
	});

	it("reuses a live ID after the last unsubscribe while its socket is closing", () => {
		useFakeWebSocket();
		FakeWebSocket.deferClose = true;
		const reusedLiveId = "41";
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const firstSubscription = client.subscribe(query("first"));
		const firstSocket = connectAndAdmit(reusedLiveId);
		baselineSync(firstSocket, "first", reusedLiveId);

		firstSubscription.unsubscribe();
		expect(firstSocket.readyState).toBe(2);

		const replacement = client.subscribe(query("replacement"));
		expect(FakeWebSocket.instances).toHaveLength(2);
		const replacementSocket = connectAndAdmit(reusedLiveId);
		baselineSync(replacementSocket, "replacement", reusedLiveId);
		expect(replacement.getSnapshot()).toMatchObject({
			status: "live",
			data: [{ id: 1, title: "replacement" }],
		});

		firstSocket.finishClose();
		expect(replacement.getSnapshot().status).toBe("live");
		client.close();
	});

	it("confirms transactions visible to an applied MVCC snapshot", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		let resolvedBeforeEnd = false;
		const beforeXmin = subscription.awaitTxId("99").then(() => {
			resolvedBeforeEnd = true;
		});
		const atXmin = subscription.awaitTxId("100");
		const inProgress = subscription.awaitTxId("103");
		const atXmax = subscription.awaitTxId("105");

		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "1",
			mvcc: { xmin: "100", xmax: "105", xip: ["103"] },
		});
		await Promise.resolve();
		expect(resolvedBeforeEnd).toBe(false);
		socket.receive({
			type: "baseline_sync_end",
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "1",
			batch_count: 0,
		});

		await expect(beforeXmin).resolves.toBeUndefined();
		await expect(atXmin).resolves.toBeUndefined();
		await expect(subscription.awaitTxId("104")).resolves.toBeUndefined();
		let inProgressResolved = false;
		let atXmaxResolved = false;
		void inProgress.then(
			() => {
				inProgressResolved = true;
			},
			() => undefined,
		);
		void atXmax.then(
			() => {
				atXmaxResolved = true;
			},
			() => undefined,
		);
		await Promise.resolve();
		expect(inProgressResolved).toBe(false);
		expect(atXmaxResolved).toBe(false);

		subscription.unsubscribe();
		await expect(inProgress).rejects.toThrow("subscription is closed");
		await expect(atXmax).rejects.toThrow("subscription is closed");
		client.close();
	});

	it("confirms a transaction when a later reset snapshot proves it visible", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");
		const confirmation = subscription.awaitTxId("42");

		socket.receive({ type: "open", publication_id: "reset" });
		socket.receive({
			type: "reset_required",
			publication_id: "reset",
			index: 0,
			targets: [{ live_id: "41", epoch: "2", first_sequence: "1" }],
		});
		socket.receive({
			type: "commit",
			publication_id: "reset",
			body_count: 1,
			frontier: { lsn: "0/20" },
		});
		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			live_id: "41",
			epoch: "2",
			baseline_sync_attempt: "1",
			mvcc: { xmin: "43", xmax: "44", xip: [] },
		});
		socket.receive({
			type: "baseline_sync_end",
			live_id: "41",
			epoch: "2",
			baseline_sync_attempt: "1",
			batch_count: 0,
		});

		await expect(confirmation).resolves.toBeUndefined();
		client.close();
	});

	it("times out transaction waits and rejects them when closed", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));

		await expect(subscription.awaitTxId("9", 1)).rejects.toThrow(
			"Timed out waiting for live-query transaction 9",
		);
		await expect(subscription.awaitTxId("not-a-txid")).rejects.toThrow(
			"decimal string",
		);
		await expect(
			subscription.awaitTxId("18446744073709551616"),
		).rejects.toThrow("exceeds uint64");
		await expect(subscription.awaitTxId("12", -1)).rejects.toThrow(
			"non-negative",
		);
		const pending = subscription.awaitTxId("10");
		subscription.unsubscribe();
		await expect(pending).rejects.toThrow("subscription is closed");
		await expect(subscription.awaitTxId("11")).rejects.toThrow(
			"subscription is closed",
		);
		client.close();
	});

	it("waits for the full timeout when it exceeds the host timer range", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(query("initial"));
		// Advance the wait deadlines without advancing transport timers.
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "performance"],
		});
		const timeout = 2 ** 31 + 100;
		const failed = vi.fn();
		const waits = Promise.all([
			subscription.awaitTxId("42", timeout).catch(failed),
			subscription.awaitRows(() => false, timeout).catch(failed),
		]);
		try {
			await vi.advanceTimersByTimeAsync(2 ** 31);
			expect(failed).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(100);
			await waits;
			expect(failed.mock.calls.map(([error]) => error.message)).toEqual([
				"Timed out waiting for live-query transaction 42",
				"Timed out waiting for live-query rows",
			]);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			client.close();
		}
	});

	it("cancels long row and transaction timeouts when an update satisfies the waits", async () => {
		useFakeWebSocket();
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "performance"],
		});
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");
		const idleTimerCount = vi.getTimerCount();
		const timeout = 2 ** 31 + 100;
		const waits = Promise.allSettled([
			subscription.awaitTxId("42", timeout),
			subscription.awaitRows(
				(rows) => rows[0]?.title === "after",
				timeout,
			),
		]);
		try {
			await vi.advanceTimersByTimeAsync(10);
			publication(
				socket,
				[{ op: "upsert", row_key: ROW_KEY, values: ["1", "after"] }],
				["42"],
			);
			expect(await waits).toMatchObject([
				{ status: "fulfilled" },
				{ status: "fulfilled" },
			]);
			expect(vi.getTimerCount()).toBe(idleTimerCount);
		} finally {
			client.close();
		}
	});

	it("waits for matching materialized rows and handles an existing match", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		await expect(
			subscription.awaitRows((rows) => rows[0]?.title === "before"),
		).resolves.toBeUndefined();
		const matchingRows = subscription.awaitRows(
			(rows) => rows[0]?.title === "after",
		);
		publication(
			socket,
			[
				{
					op: "upsert",
					row_key: ROW_KEY,
					values: ["1", "after"],
				},
			],
			["42"],
		);

		await expect(matchingRows).resolves.toBeUndefined();
		client.close();
	});

	it("times out row waits and rejects them when closed", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"), {
			initialData: [{ id: 1, title: "before" }],
		});

		await expect(subscription.awaitRows(() => false, 1)).rejects.toThrow(
			"Timed out waiting for live-query rows",
		);
		await expect(subscription.awaitRows(() => false, -1)).rejects.toThrow(
			"non-negative",
		);
		const predicateError = new Error("predicate failed");
		await expect(
			subscription.awaitRows(() => {
				throw predicateError;
			}),
		).rejects.toBe(predicateError);
		const pending = subscription.awaitRows(() => false);
		subscription.unsubscribe();
		await expect(pending).rejects.toThrow("subscription is closed");
		client.close();
	});

	it.each([
		false,
		true,
	])("automatically renews a subscription only after opt-in (materialized: %s)", async (materialized) => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const initial = query("initial");
		const seal = vi.fn(async () => query("replacement"));
		const subscription = materialized
			? client.subscribe(initial, { sealer: { seal } })
			: client.subscribe(initial, {
					materialize: false,
					sealer: { seal },
				});
		const socket = connectAndAdmit();
		answerHeartbeats(socket);
		baselineSync(socket, "before");
		await vi.advanceTimersByTimeAsync(40_000);
		expect(seal).not.toHaveBeenCalled();
		const stop = subscription.autoRenew();
		expect(subscription.autoRenew()).toBe(stop);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(seal).toHaveBeenCalledOnce();
		expect(socket.sent.at(-1)).toMatchObject({
			type: "renew",
			authorization: query("replacement").capability,
		});
		socket.receive({ type: "renewed", live_id: "41" });
		await vi.advanceTimersByTimeAsync(0);
		expect(subscription.getState().status).toBe("live");
		stop();
		await vi.advanceTimersByTimeAsync(50_000);
		expect(seal).toHaveBeenCalledOnce();
		client.close();
	});

	it.each([
		"stop",
		"unsubscribe",
		"close",
	] as const)("aborts a pending seal and ignores its result on %s", async (action) => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		let resolve!: (query: SealedLiveQuery<MessageRow>) => void;
		let signal: AbortSignal | undefined;
		const seal = vi.fn((options?: { signal?: AbortSignal }) => {
			signal = options?.signal;
			return new Promise<SealedLiveQuery<MessageRow>>((done) => {
				resolve = done;
			});
		});
		const subscription = client.subscribe(
			{ ...query("initial"), expiresAt: Date.now() + 10_001 },
			{ sealer: { seal } },
		);
		const socket = connectAndAdmit();
		answerHeartbeats(socket);
		baselineSync(socket, "before");
		const stop = subscription.autoRenew();
		await vi.advanceTimersByTimeAsync(1);
		expect(seal).toHaveBeenCalledOnce();
		if (action === "stop") stop();
		else if (action === "unsubscribe") subscription.unsubscribe();
		else client.close();
		expect(signal?.aborted).toBe(true);
		resolve(query("late"));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(socket.sent.some((message) => message.type === "renew")).toBe(
			false,
		);
		client.close();
	});

	it("reschedules automatic renewal after manual renewal", async () => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const seal = vi.fn(async () => query("automatic"));
		const subscription = client.subscribe(
			{ ...query("initial"), expiresAt: Date.now() + 15_000 },
			{ sealer: { seal } },
		);
		const socket = connectAndAdmit();
		answerHeartbeats(socket);
		baselineSync(socket, "before");
		const stop = subscription.autoRenew();
		const pending = subscription.renew(query("manual"));
		stop();
		socket.receive({ type: "renewed", live_id: "41" });
		await pending;
		subscription.autoRenew();
		stop();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(seal).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(45_000);
		expect(seal).toHaveBeenCalledOnce();
		client.close();
	});

	it("does not let an older renewal acceptance hide a newer refresh failure", async () => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const seal = vi
			.fn(async () => query("wrong", "22".repeat(32)))
			.mockImplementationOnce(async () => ({
				...query("valid"),
				expiresAt: Date.now() + 10_001,
			}));
		const subscription = client.subscribe(
			{ ...query("initial"), expiresAt: Date.now() + 10_001 },
			{ sealer: { seal } },
		);
		const socket = connectAndAdmit();
		answerHeartbeats(socket);
		baselineSync(socket, "before");
		subscription.autoRenew();
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.sent.at(-1)).toMatchObject({
			type: "renew",
			authorization: query("valid").capability,
		});
		await vi.advanceTimersByTimeAsync(1_000);
		const failed = subscription.getState();
		expect(failed).toMatchObject({
			status: "error",
			error: { code: "QUERY_REFRESH_FAILED" },
		});
		socket.receive({ type: "renewed", live_id: "41" });
		await vi.advanceTimersByTimeAsync(0);
		expect(subscription.getState()).toBe(failed);
		const recovery = subscription.renew(query("manual recovery"));
		socket.receive({ type: "renewed", live_id: "41" });
		await recovery;
		expect(subscription.getState().status).toBe("live");
		client.close();
	});

	it.each([
		false,
		true,
	])("recovers from a refresh error and respects explicit stop: %s", async (stopBeforeRecovery) => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const seal = vi.fn(async () => query("wrong", "22".repeat(32)));
		const subscription = client.subscribe(
			{ ...query("initial"), expiresAt: Date.now() + 10_001 },
			{ sealer: { seal } },
		);
		const socket = connectAndAdmit();
		answerHeartbeats(socket);
		baselineSync(socket, "before");
		const stop = subscription.autoRenew();
		await vi.advanceTimersByTimeAsync(1);
		expect(subscription.getSnapshot()).toMatchObject({
			status: "error",
			error: { code: "QUERY_REFRESH_FAILED" },
			data: [{ id: 1, title: "before" }],
		});
		await vi.advanceTimersByTimeAsync(1_000);
		expect(seal).toHaveBeenCalledOnce();
		if (stopBeforeRecovery) stop();
		seal.mockImplementation(async () => query("automatic recovery"));
		const pending = subscription.renew(query("correct"));
		socket.receive({ type: "renewed", live_id: "41" });
		await pending;
		expect(subscription.getSnapshot()).toMatchObject({
			status: "live",
			error: undefined,
			data: [{ id: 1, title: "before" }],
		});
		await vi.advanceTimersByTimeAsync(50_000);
		expect(seal).toHaveBeenCalledTimes(stopBeforeRecovery ? 1 : 2);
		if (!stopBeforeRecovery) {
			// Heartbeat pings can follow the renew.
			expect(
				socket.sent
					.filter((message) => message.type === "renew")
					.at(-1),
			).toMatchObject({
				authorization: query("automatic recovery").capability,
			});
		}
		client.close();
	});

	it("renews only with a sealed query for the same query", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		const renewal = subscription.renew(query("replacement"));
		expect(socket.sent.at(-1)).toEqual({
			type: "renew",
			live_id: "41",
			authorization: query("replacement").capability,
		});
		socket.receive({ type: "renewed", live_id: "41" });
		await expect(renewal).resolves.toBeUndefined();
		await expect(
			subscription.renew(query("other", "22".repeat(32))),
		).rejects.toThrow("same query");
		client.close();
	});

	it("reports rejected renewal attempts without warning for superseded ones", async () => {
		useFakeWebSocket();
		vi.useFakeTimers();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "warn",
			logger: (entry) => events.push(entry.event),
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		socket.close();

		const superseded = subscription.renew(query("next"));
		const newest = subscription.renew(query("newest"));
		await expect(superseded).rejects.toMatchObject({
			code: "renewal_superseded",
		});
		await vi.runAllTicks();
		expect(events).not.toContain("subscription_renewal_failed");

		await vi.advanceTimersByTimeAsync(1_000);
		const replacementSocket = FakeWebSocket.instances.at(-1);
		expect(replacementSocket).toBeDefined();
		replacementSocket?.open();
		replacementSocket?.receive({ type: "ready" });
		replacementSocket?.receive({
			type: "subscribe_rejected",
			request_id: "2",
			code: "authorization_expired",
			message: "expired",
		});

		await expect(newest).rejects.toMatchObject({
			code: "authorization_expired",
		});
		await vi.runAllTicks();
		expect(events).toContain("subscription_renewal_failed");
		client.close();
	});

	it("recovers the same logical subscription after its capability expires", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		const resets: unknown[] = [];
		subscription.onUpdate((update) => {
			if (update.type === "rows") resets.push(update.rows);
		});
		baselineSync(socket, "before");
		socket.receive({
			type: "subscription_error",
			live_id: "41",
			code: "authorization_expired",
			message: "expired",
		});
		expect(subscription.getSnapshot()).toEqual({
			status: "stale",
			error: undefined,
			data: [{ id: 1, title: "before" }],
		});

		const renewal = subscription.renew(query("replacement"));
		expect(socket.sent.at(-1)).toEqual({
			type: "subscribe",
			request_id: "2",
			authorization: query("replacement").capability,
		});
		socket.receive({
			type: "subscribed",
			request_id: "2",
			live_id: "42",
			epoch: "2",
			first_sequence: "1",
			columns: [
				{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
				{ name: "title", type_oid: 25, typmod: -1, codec: "pg_text" },
			],
		});
		await expect(renewal).resolves.toBeUndefined();
		expect(subscription.getSnapshot().status).toBe("connecting");

		baselineSync(socket, "after", "42", "2");
		expect(subscription.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [{ id: 1, title: "after" }],
		});
		expect(resets).toEqual([
			[{ rowId: ROW_KEY, row: { id: 1, title: "before" } }],
			[{ rowId: ROW_KEY, row: { id: 1, title: "after" } }],
		]);

		subscription.unsubscribe();
		subscription.unsubscribe();
		expect(subscription.getSnapshot().status).toBe("closed");
		client.close();
	});

	it("maps permanent subscription failures to error", async () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
		});
		const subscription = client.subscribe(query("initial"));
		const socket = connectAndAdmit();
		const matchingRows = subscription.awaitRows(() => false);
		let transactionFailure: unknown;
		void subscription.awaitTxId("42").catch((error: unknown) => {
			transactionFailure = error;
		});
		socket.receive({
			type: "subscription_error",
			live_id: "41",
			code: "baseline_sync_failed",
			message: "invalid input syntax for type integer",
			sqlstate: "22P02",
		});
		expect(subscription.getSnapshot()).toMatchObject({
			status: "error",
			error: {
				code: "baseline_sync_failed",
				retryable: false,
				sqlState: "22P02",
				message: "invalid input syntax for type integer",
			},
		});
		await expect(matchingRows).rejects.toMatchObject({
			code: "baseline_sync_failed",
			retryable: false,
			sqlState: "22P02",
		});
		await Promise.resolve();
		expect(transactionFailure).toMatchObject({
			code: "baseline_sync_failed",
			retryable: false,
			sqlState: "22P02",
		});
		await expect(subscription.awaitTxId("43")).rejects.toMatchObject({
			code: "baseline_sync_failed",
			retryable: false,
			sqlState: "22P02",
		});
		client.close();
	});

	it("contains parser failures to one subscription on a shared connection", () => {
		useFakeWebSocket();
		const original = new Error("application parser failed");
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			parsers: defineParsers({
				90000: () => {
					throw original;
				},
			}),
		});
		const failed = client.subscribe(query("failed"));
		const surviving = client.subscribe(query("surviving"));
		const socket = FakeWebSocket.instances[0];
		if (!socket) throw new Error("Missing test WebSocket");
		socket.open();
		socket.receive({ type: "ready" });
		const requests = socket.sent.filter(
			(message) => message.type === "subscribe",
		);
		const failedRequest = requests[0];
		const survivingRequest = requests[1];
		if (!failedRequest || !survivingRequest) {
			throw new Error("Missing subscribe request");
		}
		socket.receive({
			type: "subscribed",
			request_id: failedRequest.request_id,
			live_id: "41",
			epoch: "1",
			first_sequence: "1",
			columns: [
				{
					name: "value",
					type_oid: 90000,
					typmod: -1,
					codec: "pg_text",
				},
			],
		});
		socket.receive({
			type: "subscribed",
			request_id: survivingRequest.request_id,
			live_id: "42",
			epoch: "1",
			first_sequence: "1",
			columns: [
				{ name: "value", type_oid: 25, typmod: -1, codec: "pg_text" },
			],
		});
		emptySnapshot(socket, "41");
		emptySnapshot(socket, "42");

		socket.receive({ type: "open", publication_id: "shared" });
		socket.receive({
			type: "keyed_results",
			publication_id: "shared",
			index: 0,
			txids: ["42"],
			targets: [
				{ live_id: "41", epoch: "1", sequence: "1" },
				{ live_id: "42", epoch: "1", sequence: "1" },
			],
			changes: [
				{ op: "upsert", row_key: ROW_KEY, values: ["private-value"] },
			],
		});
		socket.receive({
			type: "commit",
			publication_id: "shared",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});

		expect(failed.getSnapshot()).toMatchObject({
			status: "error",
			data: [],
			error: {
				code: "parser_error",
				retryable: false,
				cause: original,
			},
		});
		expect(failed.getSnapshot().error?.message).toContain("value");
		expect(failed.getSnapshot().error?.message).toContain("90000");
		expect(failed.getSnapshot().error?.message).not.toContain(
			"private-value",
		);
		expect(surviving.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [{ value: "private-value" }],
		});
		expect(socket.sent).toContainEqual({
			type: "unsubscribe",
			live_id: "41",
		});
		expect(socket.readyState).toBe(1);
		client.close();
	});

	it("discards the baseline and complete replay backlog when a replay value fails to parse", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
			parsers: defineParsers({
				90000: (value) => {
					if (value === "bad") throw new Error("bad value");
					return value;
				},
			}),
		});
		const initialData = [{ id: 7, title: "retained" }];
		const subscription = client.subscribe(query("replay parser"), {
			initialData,
		});
		const onUpdate = vi.fn();
		subscription.onUpdate(onUpdate);
		const socket = defined(FakeWebSocket.instances[0]);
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
			columns: [
				{
					name: "title",
					type_oid: 90000,
					typmod: -1,
					codec: "pg_text",
				},
			],
		});
		const target = {
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "1",
		};
		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			...target,
			mvcc: { xmin: "1", xmax: "2", xip: [] },
		});
		socket.receive({
			type: "baseline_sync_batch",
			...target,
			index: 0,
			rows: [{ row_key: ROW_KEY, values: ["baseline"] }],
		});
		publication(
			socket,
			[{ op: "upsert", row_key: ROW_KEY, values: ["bad"] }],
			["42"],
		);
		expect(subscription.getSnapshot().data).toEqual(initialData);
		socket.receive({
			type: "baseline_sync_end",
			...target,
			batch_count: 1,
		});
		await Promise.resolve();
		expect(subscription.getSnapshot()).toMatchObject({
			status: "error",
			data: initialData,
			error: { code: "parser_error" },
		});
		expect(onUpdate).not.toHaveBeenCalled();
		expect(events).not.toContain("subscription_baseline_sync_completed");
		client.close();
	});

	it.each([
		false,
		true,
	])("abandons a shared publication when a parser closes the client: throws=%s", async (throws) => {
		useFakeWebSocket();
		const events: string[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
			parsers: defineParsers({
				90000: (value) => {
					client.close();
					if (throws) throw new Error("after close");
					return value;
				},
			}),
		});
		const subscriptions = [
			client.subscribe(query("close parser")),
			client.subscribe(query("sibling")),
		];
		const socket = defined(FakeWebSocket.instances[0]);
		socket.open();
		socket.receive({ type: "ready" });
		const requests = socket.sent.filter(
			(message) => message.type === "subscribe",
		);
		for (const [index, request] of requests.entries()) {
			const liveId = String(41 + index);
			socket.receive({
				type: "subscribed",
				request_id: request.request_id,
				live_id: liveId,
				epoch: "1",
				first_sequence: "1",
				columns: [
					{
						name: "value",
						type_oid: 90000,
						typmod: -1,
						codec: "pg_text",
					},
				],
			});
			emptySnapshot(socket, liveId);
		}
		await Promise.resolve();
		events.length = 0;
		const onUpdate = vi.fn();
		for (const subscription of subscriptions)
			subscription.onUpdate(onUpdate);
		socket.receive({ type: "open", publication_id: "close" });
		socket.receive({
			type: "keyed_results",
			publication_id: "close",
			index: 0,
			txids: ["42"],
			targets: ["41", "42"].map((live_id) => ({
				live_id,
				epoch: "1",
				sequence: "1",
			})),
			changes: [{ op: "upsert", row_key: ROW_KEY, values: ["close"] }],
		});
		socket.receive({
			type: "commit",
			publication_id: "close",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
		await Promise.resolve();
		expect(events).toContain("client_closed");
		expect(events).not.toContain("connection_failed");
		expect(events).not.toContain("connection_publication_committed");
		expect(onUpdate).not.toHaveBeenCalled();
		for (const subscription of subscriptions)
			expect(subscription.getSnapshot()).toMatchObject({
				status: "closed",
				data: [],
			});
	});

	it("does not partially apply a batch when a later value fails to parse", () => {
		useFakeWebSocket();
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			parsers: defineParsers({
				90000: (value) => {
					if (value === "bad") throw new Error("bad value");
					return value;
				},
			}),
		});
		const subscription = client.subscribe(query("atomic"), {
			initialData: [{ id: 7, title: "retained" }],
		});
		const socket = FakeWebSocket.instances[0];
		if (!socket) throw new Error("Missing test WebSocket");
		socket.open();
		socket.receive({ type: "ready" });
		const request = socket.sent.find(
			(message) => message.type === "subscribe",
		);
		if (!request) throw new Error("Missing subscribe request");
		socket.receive({
			type: "subscribed",
			request_id: request.request_id,
			live_id: "41",
			epoch: "1",
			first_sequence: "1",
			columns: [
				{
					name: "title",
					type_oid: 90000,
					typmod: -1,
					codec: "pg_text",
				},
			],
		});
		emptySnapshot(socket, "41");
		socket.receive({ type: "open", publication_id: "atomic" });
		socket.receive({
			type: "keyed_results",
			publication_id: "atomic",
			index: 0,
			txids: ["44"],
			targets: [{ live_id: "41", epoch: "1", sequence: "1" }],
			changes: [
				{ op: "upsert", row_key: ROW_KEY, values: ["good"] },
				{ op: "upsert", row_key: "b".repeat(64), values: ["bad"] },
			],
		});
		socket.receive({
			type: "commit",
			publication_id: "atomic",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});

		expect(subscription.getSnapshot()).toMatchObject({
			status: "error",
			data: [],
			error: { code: "parser_error" },
		});
		client.close();
	});
});

describe("RealtimeClient capability expiry", () => {
	// Realtime ends a subscription exactly at its capability's expiry, then
	// closes the connection with protocol_error if a renew names its live ID.
	function issued(
		capabilityId: string,
		issuerClockOffsetMs = 0,
	): SealedLiveQuery<MessageRow> {
		const issuedAt = Date.now() + issuerClockOffsetMs;
		return {
			...query(capabilityId),
			issuedAt,
			expiresAt: issuedAt + 60_000,
		};
	}

	function answerPings(socket: FakeWebSocket): void {
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			send(data);
			const message = JSON.parse(data);
			if (message.type === "ping")
				socket.receive({ type: "pong", token: message.token });
		};
	}

	function renewals(socket: FakeWebSocket): Record<string, unknown>[] {
		return socket.sent.filter((message) => message.type === "renew");
	}

	function start(
		initial: SealedLiveQuery<MessageRow>,
		refreshQuery: () => Promise<SealedLiveQuery<MessageRow>>,
	) {
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(initial);
		const socket = connectAndAdmit();
		answerPings(socket);
		baselineSync(socket, "cached");
		const controller = new QueryRefreshController({
			query: initial,
			refreshQuery,
			renewSubscription: (replacement) => subscription.renew(replacement),
			onRefreshExhausted: vi.fn(),
			subscription,
		});
		controller.start();
		return {
			socket,
			subscription,
			close: () => {
				controller.stop();
				client.close();
			},
		};
	}

	it("refreshes when a third of the capability's lifetime remains", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const replacement = vi.fn(async () => issued("replacement"));
		const { socket, close } = start(issued("initial"), replacement);
		try {
			await vi.advanceTimersByTimeAsync(39_999);
			expect(replacement).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(replacement).toHaveBeenCalledOnce();
			expect(renewals(socket)).toEqual([
				expect.objectContaining({ live_id: "41" }),
			]);
		} finally {
			close();
		}
	});

	it("renews on time when the local clock is behind the issuer's", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		// Realtime and the issuer agree; this device's clock is 30 s slow, so
		// each capability looks 30 s longer-lived than it is.
		const behindMs = 30_000;
		const refreshQuery = vi.fn(async () => issued("replacement", behindMs));
		const { socket, close } = start(
			issued("initial", behindMs),
			refreshQuery,
		);
		try {
			// The initial capability ends 60 s from now, on Realtime's clock.
			await vi.advanceTimersByTimeAsync(55_000);
			expect(refreshQuery).toHaveBeenCalledOnce();
			expect(renewals(socket)).toHaveLength(1);
			socket.receive({ type: "renewed", live_id: "41" });
			// Each replacement is measured from its request, not its expiresAt.
			await vi.advanceTimersByTimeAsync(40_000);
			expect(refreshQuery).toHaveBeenCalledTimes(2);
			expect(renewals(socket)).toHaveLength(2);
		} finally {
			close();
		}
	});

	it("keeps renewing in place, not resubscribing, when the device clock runs ahead", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		// The issuer and Realtime are 56 s behind this device: every fresh
		// capability looks like it has 4 s left.
		const seal = vi.fn(async () =>
			issued(`replacement ${seal.mock.calls.length}`, -56_000),
		);
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(issued("initial", -56_000), {
			sealer: { seal },
		});
		const socket = connectAndAdmit();
		answerPings(socket);
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			send(data);
			const message = JSON.parse(data);
			if (message.type === "renew")
				socket.receive({ type: "renewed", live_id: "41" });
		};
		baselineSync(socket, "cached");
		subscription.autoRenew();
		try {
			await vi.advanceTimersByTimeAsync(10_000);
			expect(seal.mock.calls.length).toBeGreaterThan(1);
			expect(renewals(socket).length).toBe(seal.mock.calls.length);
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(1);
			expect(subscription.getState().status).toBe("live");
		} finally {
			client.close();
		}
	});

	it("waits for a delivery to finish before resubscribing for a renew from a rows listener", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(issued("initial"));
		const socket = connectAndAdmit();
		answerPings(socket);
		await vi.advanceTimersByTimeAsync(56_000);
		let renewal: Promise<void> | undefined;
		subscription.onUpdate(() => {
			renewal ??= subscription.renew(issued("fresh"));
		});
		// A change committed while the baseline is open is replayed after it,
		// in the same delivery as the baseline's rows.
		socket.receive({
			type: "baseline_sync_start",
			scope: { kind: "all" },
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "1",
			mvcc: { xmin: "1", xmax: "2", xip: [] },
		});
		socket.receive({ type: "open", publication_id: "during" });
		socket.receive({
			type: "keyed_results",
			publication_id: "during",
			index: 0,
			txids: ["42"],
			targets: [{ live_id: "41", epoch: "1", sequence: "1" }],
			changes: [
				{ op: "upsert", row_key: ROW_KEY_B, values: ["2", "late"] },
			],
		});
		socket.receive({
			type: "commit",
			publication_id: "during",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
		socket.receive({
			type: "baseline_sync_batch",
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "1",
			index: 0,
			rows: [{ row_key: ROW_KEY, values: ["1", "baseline"] }],
		});
		socket.receive({
			type: "baseline_sync_end",
			live_id: "41",
			epoch: "1",
			baseline_sync_attempt: "1",
			batch_count: 1,
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(renewal).toBeDefined();
			expect(subscription.getState().status).not.toBe("error");
			expect(socket.readyState).toBe(1);
			expect(renewals(socket)).toEqual([]);
			expect(socket.sent.at(-1)).toMatchObject({
				type: "subscribe",
				authorization: issued("fresh").capability,
			});
			// The old live ID's results no longer count: the subscription waits
			// for the new one.
			expect(subscription.getState().status).toBe("connecting");
		} finally {
			void renewal?.catch(() => undefined);
			client.close();
		}
	});

	it("times a renewal from when its slow refresh started", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		// The issuer's and Realtime's clock is 6 s ahead of this device, and
		// the app's seal callback is slow: 10 s, then 17 s. The capability it
		// returns was issued when the call started.
		const aheadMs = 6_000;
		const durations = [10_000, 17_000];
		const seal = vi.fn(async () => {
			const replacement = issued(
				`replacement ${seal.mock.calls.length}`,
				aheadMs,
			);
			const delay = durations[seal.mock.calls.length - 1] ?? 0;
			await new Promise((resolve) => setTimeout(resolve, delay));
			return replacement;
		});
		useFakeWebSocket();
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscription = client.subscribe(issued("initial", aheadMs), {
			sealer: { seal },
		});
		const socket = connectAndAdmit();
		answerPings(socket);
		baselineSync(socket, "cached");
		subscription.autoRenew();
		try {
			// The first refresh starts at 40 s and resolves at 50 s, with 10 s
			// left on the initial capability: an ordinary renew.
			await vi.advanceTimersByTimeAsync(50_000);
			expect(renewals(socket)).toHaveLength(1);
			socket.receive({ type: "renewed", live_id: "41" });
			// The second starts at 80 s and resolves at 97 s. On Realtime's
			// clock the held capability then has 3 s left, inside the 5 s margin.
			// Timed from the renew() call at 50 s, it would look like 9 s.
			await vi.advanceTimersByTimeAsync(47_000);
			expect(seal).toHaveBeenCalledTimes(2);
			expect(renewals(socket)).toHaveLength(1);
			expect(
				socket.sent
					.filter((message) => message.type === "subscribe")
					.at(-1),
			).toMatchObject({
				type: "subscribe",
				authorization: query("replacement 2").capability,
			});
		} finally {
			client.close();
		}
	});

	it("does not treat a cached refresh result as freshly issued", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		const initial = issued("initial");
		// The app's first refresh, at 140 s, returns a capability it cached
		// at 90 s.
		const cached = issued("cached", -10_000);
		const expiries = new Map([
			[initial.capability, initial.expiresAt],
			[cached.capability, cached.expiresAt],
		]);
		let refreshes = 0;
		const refreshQuery = vi.fn(async () => {
			if (refreshes++ === 0) return cached;
			const replacement = issued(`fresh ${refreshes}`);
			expiries.set(replacement.capability, replacement.expiresAt);
			return replacement;
		});
		const { socket, close } = start(initial, refreshQuery);
		// Model Realtime: record the expiry of the capability it holds for the
		// live ID at the moment each renew arrives, and admit resubscribes.
		let held = initial.expiresAt;
		let nextLiveId = 42;
		const arrivals: { readonly at: number; readonly expiresAt: number }[] =
			[];
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			send(data);
			const message = JSON.parse(data);
			if (message.type === "subscribe") {
				held = defined(expiries.get(message.authorization));
				const liveId = String(nextLiveId++);
				queueMicrotask(() =>
					socket.receive({
						type: "subscribed",
						request_id: message.request_id,
						live_id: liveId,
						epoch: "1",
						first_sequence: "1",
						columns: [],
					}),
				);
			}
			if (message.type !== "renew") return;
			arrivals.push({ at: Date.now(), expiresAt: held });
			held = defined(expiries.get(message.authorization));
			queueMicrotask(() =>
				socket.receive({ type: "renewed", live_id: message.live_id }),
			);
		};
		try {
			await vi.advanceTimersByTimeAsync(200_000);
			expect(refreshQuery.mock.calls.length).toBeGreaterThan(3);
			expect(arrivals.length).toBeGreaterThan(3);
			for (const arrival of arrivals)
				expect(arrival.expiresAt - arrival.at).toBeGreaterThanOrEqual(
					5_000,
				);
		} finally {
			close();
		}
	});

	it("resubscribes rather than renews when a refresh is delayed past expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		let replacement: SealedLiveQuery<MessageRow> | undefined;
		const refreshQuery = vi.fn(async () => {
			replacement = issued("replacement");
			return replacement;
		});
		const { socket, subscription, close } = start(
			issued("initial"),
			refreshQuery,
		);
		try {
			await vi.advanceTimersByTimeAsync(35_000);
			// The device sleeps for 30 s. Timers and the monotonic clock stop;
			// the wall clock does not. The refresh is now overdue.
			vi.setSystemTime(Date.now() + 30_000);
			await vi.advanceTimersByTimeAsync(15_000);
			expect(refreshQuery).toHaveBeenCalledOnce();
			expect(renewals(socket)).toEqual([]);
			expect(
				socket.sent
					.filter((message) => message.type === "subscribe")
					.at(-1),
			).toEqual({
				type: "subscribe",
				request_id: "2",
				authorization: replacement?.capability,
			});
			// Realtime ended the old live ID at expiry.
			socket.receive({
				type: "subscription_error",
				live_id: "41",
				code: "authorization_expired",
				message: "expired",
			});
			socket.receive({
				type: "subscribed",
				request_id: "2",
				live_id: "42",
				epoch: "1",
				first_sequence: "1",
				columns: [
					{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
					{
						name: "title",
						type_oid: 25,
						typmod: -1,
						codec: "pg_text",
					},
				],
			});
			baselineSync(socket, "refreshed", "42");
			expect(subscription.getState().status).toBe("live");
			expect(socket.readyState).toBe(1);
		} finally {
			close();
		}
	});
});

function useFakeWebSocket(): void {
	vi.stubGlobal("WebSocket", FakeWebSocket);
}

function connectAndAdmit(liveId = "41"): FakeWebSocket {
	const socket = defined(FakeWebSocket.instances.at(-1));
	socket.open();
	socket.receive({ type: "ready" });
	const request = defined(
		socket.sent.find((message) => message.type === "subscribe"),
	);
	socket.receive({
		type: "subscribed",
		request_id: request.request_id,
		live_id: liveId,
		epoch: "1",
		first_sequence: "1",
		columns: [
			{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
			{ name: "title", type_oid: 25, typmod: -1, codec: "pg_text" },
		],
	});
	return socket;
}

function baselineSync(
	socket: FakeWebSocket,
	title: string,
	liveId = "41",
	epoch = "1",
): void {
	baselineSyncRows(
		socket,
		[[{ row_key: ROW_KEY, values: ["1", title] }]],
		liveId,
		epoch,
	);
}

function baselineSyncRows(
	socket: FakeWebSocket,
	batches: readonly (readonly {
		readonly row_key: string;
		readonly values: readonly (string | null)[];
	}[])[],
	liveId = "41",
	epoch = "1",
): void {
	socket.receive({
		type: "baseline_sync_start",
		scope: { kind: "all" },
		live_id: liveId,
		epoch,
		baseline_sync_attempt: "1",
		mvcc: { xmin: "1", xmax: "2", xip: [] },
	});
	for (const [index, rows] of batches.entries()) {
		socket.receive({
			type: "baseline_sync_batch",
			live_id: liveId,
			epoch,
			baseline_sync_attempt: "1",
			index,
			rows,
		});
	}
	socket.receive({
		type: "baseline_sync_end",
		live_id: liveId,
		epoch,
		baseline_sync_attempt: "1",
		batch_count: batches.length,
	});
}

function reset(socket: FakeWebSocket, epoch: string): void {
	socket.receive({ type: "open", publication_id: `reset-${epoch}` });
	socket.receive({
		type: "reset_required",
		publication_id: `reset-${epoch}`,
		index: 0,
		targets: [{ live_id: "41", epoch, first_sequence: "1" }],
	});
	socket.receive({
		type: "commit",
		publication_id: `reset-${epoch}`,
		body_count: 1,
		frontier: { lsn: "0/10" },
	});
}

function emptySnapshot(
	socket: FakeWebSocket,
	liveId: string,
	epoch = "1",
): void {
	socket.receive({
		type: "baseline_sync_start",
		scope: { kind: "all" },
		live_id: liveId,
		epoch,
		baseline_sync_attempt: "1",
		mvcc: { xmin: "1", xmax: "2", xip: [] },
	});
	socket.receive({
		type: "baseline_sync_end",
		live_id: liveId,
		epoch,
		baseline_sync_attempt: "1",
		batch_count: 0,
	});
}

function publication(
	socket: FakeWebSocket,
	changes: readonly object[],
	txids: readonly string[],
): void {
	socket.receive({ type: "open", publication_id: "7" });
	socket.receive({
		type: "keyed_results",
		publication_id: "7",
		index: 0,
		txids,
		targets: [{ live_id: "41", epoch: "1", sequence: "1" }],
		changes,
	});
	socket.receive({
		type: "commit",
		publication_id: "7",
		body_count: 1,
		frontier: { lsn: "0/10" },
	});
}

function query(
	capabilityId: string,
	queryFingerprint = QUERY_FINGERPRINT,
): SealedLiveQuery<MessageRow> {
	return {
		capability: compactJwe(capabilityId),
		queryFingerprint,
		expiresAt: Date.now() + 60_000,
	};
}

function compactJwe(payload: string): string {
	const header = Buffer.from(
		JSON.stringify({
			alg: "dir",
			enc: "A256GCM",
			v: 1,
		}),
	).toString("base64url");
	return `${header}..a.${Buffer.from(payload).toString("base64url")}.c`;
}

function answerHeartbeats(socket: FakeWebSocket): void {
	const send = socket.send.bind(socket);
	vi.spyOn(socket, "send").mockImplementation((data) => {
		send(data);
		const message = JSON.parse(data);
		if (message.type === "ping")
			socket.receive({ type: "pong", token: message.token });
	});
}

it.each([
	true,
	false,
])("exposes eager result metadata independently of materialization (%s)", (materialize) => {
	useFakeWebSocket();
	const client = createRealtimeClient({ url: "ws://live.test" });
	const subscription = materialize
		? client.subscribe(query("metadata"))
		: client.subscribe(query("metadata"), { materialize: false });
	expect(subscription.getColumns()).toBeUndefined();
	const socket = connectAndAdmit();
	const columns = subscription.getColumns();
	expect(columns?.map((column) => column.name)).toEqual(["id", "title"]);
	baselineSync(socket, "metadata");
	reset(socket, "2");
	expect(subscription.getColumns()).toBe(columns);
	subscription.unsubscribe();
	expect(subscription.getColumns()).toBeUndefined();
	client.close();
});
