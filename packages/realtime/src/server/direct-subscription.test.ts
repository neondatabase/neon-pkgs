import { readFileSync } from "node:fs";

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type {
	MaterializedLiveQuerySubscription,
	RawLiveQuerySubscription,
} from "../client/types.js";
import { defined } from "../defined.test-helpers.js";
import {
	type FixtureKey,
	openEnvelope,
} from "./capability/envelope.test-helpers.js";
import type { RealtimeFetch } from "./capability/keys.js";
import { clearRealtimeKeyCache } from "./capability/keys.js";
import { createRealtime, type RawSqlQuery, rawSql } from "./realtime.js";

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const SECRET = encodeSecret(KEY);
const ROW_KEY = "a".repeat(64);
const [primary] = (
	JSON.parse(
		readFileSync(
			new URL(
				"../../schema/realtime-envelope-v3.fixtures.json",
				import.meta.url,
			),
			"utf8",
		),
	) as { readonly keys: readonly FixtureKey[] }
).keys as [FixtureKey];

interface MessageRow {
	readonly id: number;
	readonly body: string;
}

type FakeWebSocketListener =
	| (() => void)
	| ((event: { readonly data: unknown }) => void);

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	readonly url: string;
	readonly protocols: string | string[];
	private readonly listeners = new Map<string, Set<FakeWebSocketListener>>();

	constructor(url: string, protocols: string | string[]) {
		this.url = url;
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
		this.sent.push(message);
		if (message.type === "ping") {
			this.receive({ type: "pong", token: message.token });
		}
	}

	close(): void {
		if (this.readyState >= 2) return;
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

vi.mock("ws", () => ({ default: FakeWebSocket }));

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	FakeWebSocket.instances = [];
});

describe("trusted direct subscriptions", () => {
	it("passes its wrapper identity through the hidden client without opening extra connections", async () => {
		useFakeWebSocket();
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
			wrapper: "durable_streams",
		});
		try {
			await realtime.subscribe(messagesByOwner("alice"));
			await realtime.subscribe(messagesByOwner("bob"));
			expect(FakeWebSocket.instances).toHaveLength(1);
			const socket = defined(FakeWebSocket.instances[0]);
			socket.open();
			socket.receive({ type: "ready" });
			expect(JSON.parse(String(socket.sent[0]?.metadata))).toMatchObject({
				sdk: "javascript",
				wrapper: "durable_streams",
			});
			expect(
				socket.sent.filter((message) => message.type === "client_info"),
			).toHaveLength(1);
			expect(
				socket.sent.filter((message) => message.type === "subscribe"),
			).toHaveLength(2);
		} finally {
			realtime.close();
		}
	});

	it("forwards diagnostics to the hidden client", async () => {
		useFakeWebSocket();
		const events: string[] = [];
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
			logLevel: "info",
			logger: (entry) => events.push(entry.event),
		});

		await realtime.subscribe(messagesByOwner("alice"));
		const socket = connectAndAdmit();
		baselineSync(socket, "hello");
		await Promise.resolve();

		expect(events).toEqual(
			expect.arrayContaining(["connection_ready", "subscription_live"]),
		);
		realtime.close();
	});

	it("returns the existing materialized subscription API", async () => {
		useFakeWebSocket();
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
		});

		const subscription = await realtime.subscribe(messagesByOwner("alice"));

		expectTypeOf(subscription).toEqualTypeOf<
			MaterializedLiveQuerySubscription<MessageRow>
		>();
		expect(subscription.getSnapshot()).toEqual({
			status: "connecting",
			error: undefined,
			data: undefined,
		});
		const socket = connectAndAdmit();
		baselineSync(socket, "hello");
		expect(socket.url).toBe("ws://live.test/v1");
		expect(socket.protocols).toBe("neon.realtime.v3");
		expect(subscription.getSnapshot()).toMatchObject({
			status: "live",
			data: [{ id: 1, body: "hello" }],
		});
		await expect(
			subscription.awaitRows((rows) => rows[0]?.body === "hello"),
		).resolves.toBeUndefined();

		subscription.unsubscribe();
		expect(subscription.getState().status).toBe("closed");
		realtime.close();
	});

	it("inherits no-op transaction confirmations from progress", async () => {
		useFakeWebSocket();
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
		});
		const subscription = await realtime.subscribe(messagesByOwner("alice"));
		const socket = connectAndAdmit();
		baselineSync(socket, "unchanged");
		const listener = vi.fn();
		subscription.onChange(listener);
		const confirmation = subscription.awaitTxId("42");
		socket.receive({
			type: "progress",
			mvcc: { xmin: "1", xmax: "43", xip: [] },
		});
		await expect(confirmation).resolves.toBeUndefined();
		await expect(subscription.awaitTxId("42")).resolves.toBeUndefined();
		expect(listener).not.toHaveBeenCalled();
		expect(subscription.getSnapshot().data).toEqual([
			{ id: 1, body: "unchanged" },
		]);
		realtime.close();
	});

	it("supports raw subscriptions and closes the shared client", async () => {
		useFakeWebSocket();
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
		});
		const materialized = await realtime.subscribe(messagesByOwner("alice"));
		const raw = await realtime.subscribe(messagesByOwner("bob"), {
			materialize: false,
		});

		expectTypeOf(raw).toEqualTypeOf<RawLiveQuerySubscription<MessageRow>>();
		expect(FakeWebSocket.instances).toHaveLength(1);
		realtime.close();
		realtime.close();

		expect(materialized.getState().status).toBe("closed");
		expect(raw.getState().status).toBe("closed");
		await expect(
			realtime.subscribe(messagesByOwner("carol")),
		).rejects.toThrow("direct client is closed");
	});

	it("refreshes the same prepared query and stops after unsubscribe", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		useFakeWebSocket();
		interface AdapterQuery {
			readonly owner: string;
		}
		const prepare = vi.fn((query: AdapterQuery) =>
			messagesByOwner(query.owner),
		);
		const realtime = createRealtime<AdapterQuery>({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
			adapter: { prepare },
		});
		const subscription = await realtime.subscribe({ owner: "alice" });
		const socket = connectAndAdmit();
		const initialCapability = defined(
			socket.sent.find((message) => message.type === "subscribe"),
		).authorization;

		await vi.advanceTimersByTimeAsync(50_000);
		await flushWebCrypto(() =>
			socket.sent.some((message) => message.type === "renew"),
		);
		const renewal = socket.sent.find((message) => message.type === "renew");
		expect(renewal).toMatchObject({ type: "renew", live_id: "41" });
		expect(defined(renewal).authorization).not.toBe(initialCapability);
		socket.receive({ type: "renewed", live_id: "41" });
		await Promise.resolve();
		expect(prepare).toHaveBeenCalledOnce();

		subscription.unsubscribe();
		const renewals = socket.sent.filter(
			(message) => message.type === "renew",
		);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(
			socket.sent.filter((message) => message.type === "renew"),
		).toHaveLength(renewals.length);
		realtime.close();
	});

	it("recovers one logical subscription after an outage spanning multiple capabilities", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		useFakeWebSocket();
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			url: "ws://live.test/v1",
		});
		const subscription = await realtime.subscribe(messagesByOwner("alice"));
		const first = connectAndAdmit();
		const initialCapability = defined(
			first.sent.find((message) => message.type === "subscribe"),
		).authorization;
		baselineSync(first, "before");

		first.close();
		expect(subscription.getSnapshot()).toEqual({
			status: "connecting",
			error: undefined,
			data: [{ id: 1, body: "before" }],
		});
		await vi.advanceTimersByTimeAsync(1_000);
		const recovered = defined(FakeWebSocket.instances.at(-1));

		for (let refresh = 0; refresh < 4; refresh += 1) {
			await vi.advanceTimersByTimeAsync(50_000);
			await flushWebCrypto();
		}
		expect(subscription.getState().status).toBe("connecting");

		recovered.open();
		recovered.receive({ type: "ready" });
		const request = defined(
			recovered.sent.find((message) => message.type === "subscribe"),
		);
		expect(request.authorization).not.toBe(initialCapability);
		admitRequest(recovered, request, "42", "2");
		baselineSync(recovered, "after", "42", "2");

		expect(subscription.getSnapshot()).toEqual({
			status: "live",
			error: undefined,
			data: [{ id: 1, body: "after" }],
		});
		subscription.unsubscribe();
		realtime.close();
	});

	it("seals a rejected envelope's replacement with a new OIDC token", async () => {
		vi.useFakeTimers();
		useFakeWebSocket();
		clearRealtimeKeyCache();
		const exp = Math.floor(Date.now() / 1_000) + 3_600;
		const rejectedToken = jwt(exp);
		const newToken = jwt(exp + 1);
		const oidcToken = vi
			.fn<() => string>()
			.mockReturnValueOnce(rejectedToken)
			.mockReturnValue(newToken);
		const realtime = createRealtime({
			databaseUrl:
				"postgresql://neondb_owner@ep-test.example.test/neondb",
			oidcToken,
			url: "ws://live.test/v1",
			fetch: async () =>
				new Response(JSON.stringify({ keys: [publicJwk(primary)] }), {
					headers: { "cache-control": "public, max-age=600" },
				}),
		});
		const subscription = await realtime.subscribe(messagesByOwner("alice"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		// The session ends, and the held envelope's token is now rejected.
		socket.receive({
			type: "connection_error",
			code: "backend_session_lost",
			message: "backend session ended",
		});
		await vi.advanceTimersByTimeAsync(1_000);
		const reconnected = defined(FakeWebSocket.instances.at(-1));
		reconnected.open();
		reconnected.receive({ type: "ready" });
		const subscribes = () =>
			reconnected.sent.filter((message) => message.type === "subscribe");
		reconnected.receive({
			type: "subscribe_rejected",
			request_id: defined(subscribes()[0]).request_id,
			code: "authorization_failed",
			message: "token rejected",
		});
		expect(subscription.getState().status).toBe("stale");

		await vi.advanceTimersByTimeAsync(0);
		await flushWebCrypto(() => subscribes().length === 2);
		const retry = defined(subscribes()[1]);
		const { plaintext } = await openEnvelope(
			retry.authorization as string,
			primary,
		);
		expect(JSON.parse(plaintext).auth.credential).toBe(newToken);
		expect(oidcToken).toHaveBeenCalledTimes(2);
		realtime.close();
	});

	it("seals again with a new OIDC token when the envelope is rejected during a refresh", async () => {
		vi.useFakeTimers();
		useFakeWebSocket();
		clearRealtimeKeyCache();
		const exp = Math.floor(Date.now() / 1_000) + 3_600;
		const rejectedToken = jwt(exp);
		const newToken = jwt(exp + 1);
		const oidcToken = vi
			.fn<() => string>()
			.mockReturnValueOnce(rejectedToken)
			.mockReturnValue(newToken);
		const keys = () =>
			new Response(JSON.stringify({ keys: [publicJwk(primary)] }), {
				headers: { "cache-control": "no-store" },
			});
		let releaseKeys!: () => void;
		const fetch = vi
			.fn<RealtimeFetch>()
			.mockImplementationOnce(async () => keys())
			.mockImplementationOnce(
				() =>
					new Promise<Response>((resolve) => {
						releaseKeys = () => resolve(keys());
					}),
			)
			.mockImplementation(async () => keys());
		const realtime = createRealtime({
			databaseUrl:
				"postgresql://neondb_owner@ep-test.example.test/neondb",
			oidcToken,
			url: "ws://live.test/v1",
			fetch,
		});
		const subscription = await realtime.subscribe(messagesByOwner("alice"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		// The session ends, and the proxy is slow to answer the resubscribe.
		socket.receive({
			type: "connection_error",
			code: "backend_session_lost",
			message: "backend session ended",
		});
		await vi.advanceTimersByTimeAsync(1_000);
		const reconnected = defined(FakeWebSocket.instances.at(-1));
		reconnected.open();
		reconnected.receive({ type: "ready" });
		const subscribes = () =>
			reconnected.sent.filter((message) => message.type === "subscribe");

		// Meanwhile the scheduled refresh starts and waits for the keys. The
		// token it will seal is the one being rejected.
		await vi.advanceTimersByTimeAsync(49_000);
		await flushWebCrypto(() => fetch.mock.calls.length === 2);
		expect(fetch).toHaveBeenCalledTimes(2);
		reconnected.receive({
			type: "subscribe_rejected",
			request_id: defined(subscribes()[0]).request_id,
			code: "authorization_failed",
			message: "token rejected",
		});
		expect(subscription.getState().status).toBe("stale");

		releaseKeys();
		await flushWebCrypto(() => subscribes().length === 2);
		const { plaintext } = await openEnvelope(
			defined(subscribes()[1]).authorization as string,
			primary,
		);
		expect(JSON.parse(plaintext).auth.credential).toBe(newToken);
		realtime.close();
	});

	it("seals the fresh retry with a new OIDC token when a refresh finished just before the rejection", async () => {
		vi.useFakeTimers();
		useFakeWebSocket();
		clearRealtimeKeyCache();
		const exp = Math.floor(Date.now() / 1_000) + 3_600;
		const rejectedToken = jwt(exp);
		const newToken = jwt(exp + 1);
		const oidcToken = vi
			.fn<() => string>()
			.mockReturnValueOnce(rejectedToken)
			.mockReturnValue(newToken);
		const events: string[] = [];
		const realtime = createRealtime({
			databaseUrl:
				"postgresql://neondb_owner@ep-test.example.test/neondb",
			oidcToken,
			url: "ws://live.test/v1",
			fetch: async () =>
				new Response(JSON.stringify({ keys: [publicJwk(primary)] }), {
					headers: { "cache-control": "public, max-age=600" },
				}),
			logLevel: "debug",
			logger: (entry) => events.push(entry.event),
		});
		const credential = async (capability: unknown) =>
			JSON.parse(
				(await openEnvelope(capability as string, primary)).plaintext,
			).auth.credential;
		const subscription = await realtime.subscribe(messagesByOwner("alice"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		// The session ends, and the proxy is slow to answer the resubscribe.
		socket.receive({
			type: "connection_error",
			code: "backend_session_lost",
			message: "backend session ended",
		});
		await vi.advanceTimersByTimeAsync(1_000);
		const reconnected = defined(FakeWebSocket.instances.at(-1));
		reconnected.open();
		reconnected.receive({ type: "ready" });
		const subscribes = () =>
			reconnected.sent.filter((message) => message.type === "subscribe");

		// The scheduled refresh finishes from the cached keys and token before
		// the proxy rejects that token.
		await vi.advanceTimersByTimeAsync(49_000);
		await flushWebCrypto(() =>
			events.includes("query_refresh_callback_succeeded"),
		);
		expect(events).toContain("query_refresh_callback_succeeded");
		reconnected.receive({
			type: "subscribe_rejected",
			request_id: defined(subscribes()[0]).request_id,
			code: "authorization_failed",
			message: "token rejected",
		});
		expect(subscription.getState().status).toBe("stale");
		// The token is dropped as soon as the subscription waits.
		expect(
			await credential(
				(await realtime.seal({ query: messagesByOwner("alice") }))
					.capability,
			),
		).toBe(newToken);

		await vi.advanceTimersByTimeAsync(1_000);
		await flushWebCrypto(() => subscribes().length === 2);
		expect(await credential(defined(subscribes()[1]).authorization)).toBe(
			newToken,
		);
		realtime.close();
	});

	it("drops the OIDC token after a renewal's envelope is rejected", async () => {
		vi.useFakeTimers();
		useFakeWebSocket();
		clearRealtimeKeyCache();
		const exp = Math.floor(Date.now() / 1_000) + 3_600;
		const rejectedToken = jwt(exp);
		const newToken = jwt(exp + 1);
		const oidcToken = vi
			.fn<() => string>()
			.mockReturnValueOnce(rejectedToken)
			.mockReturnValue(newToken);
		const realtime = createRealtime({
			databaseUrl:
				"postgresql://neondb_owner@ep-test.example.test/neondb",
			oidcToken,
			url: "ws://live.test/v1",
			fetch: async () =>
				new Response(JSON.stringify({ keys: [publicJwk(primary)] }), {
					headers: { "cache-control": "public, max-age=600" },
				}),
		});
		const subscription = await realtime.subscribe(messagesByOwner("alice"));
		const socket = connectAndAdmit();
		baselineSync(socket, "before");

		// The token stops being accepted: the renewal fails, and so does the
		// resubscribe with the renewal's envelope.
		await vi.advanceTimersByTimeAsync(50_000);
		await flushWebCrypto(() =>
			socket.sent.some((message) => message.type === "renew"),
		);
		socket.receive({
			type: "subscription_error",
			live_id: "41",
			code: "renewal_failed",
			message: "token rejected",
		});
		const resubscribe = defined(
			socket.sent
				.filter((message) => message.type === "subscribe")
				.at(-1),
		);
		socket.receive({
			type: "subscribe_rejected",
			request_id: resubscribe.request_id,
			code: "authorization_failed",
			message: "token rejected",
		});
		expect(subscription.getState()).toMatchObject({
			status: "error",
			error: { code: "authorization_failed" },
		});

		const { plaintext } = await openEnvelope(
			(await realtime.seal({ query: messagesByOwner("alice") }))
				.capability,
			primary,
		);
		expect(JSON.parse(plaintext).auth.credential).toBe(newToken);
		realtime.close();
	});

	it("keeps sealing-only instances free of direct client methods", () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });

		expect("subscribe" in realtime).toBe(false);
		expect("close" in realtime).toBe(false);
		expectTypeOf(realtime).not.toHaveProperty("subscribe");
		expectTypeOf(realtime).not.toHaveProperty("close");
	});

	it("requires a WebSocket URL when direct subscriptions are enabled", () => {
		expect(() =>
			createRealtime({ secret: SECRET, db: "app", url: "" }),
		).toThrow("requires a WebSocket URL");
	});
});

function useFakeWebSocket(): void {
	vi.stubGlobal("WebSocket", FakeWebSocket);
}

function connectAndAdmit(): FakeWebSocket {
	const socket = defined(FakeWebSocket.instances.at(-1));
	socket.open();
	socket.receive({ type: "ready" });
	const request = defined(
		socket.sent.find((message) => message.type === "subscribe"),
	);
	admitRequest(socket, request, "41", "1");
	return socket;
}

function admitRequest(
	socket: FakeWebSocket,
	request: Record<string, unknown>,
	liveId: string,
	epoch: string,
): void {
	socket.receive({
		type: "subscribed",
		request_id: request.request_id,
		live_id: liveId,
		epoch,
		first_sequence: "1",
		columns: [
			{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
			{ name: "body", type_oid: 25, typmod: -1, codec: "pg_text" },
		],
	});
}

function baselineSync(
	socket: FakeWebSocket,
	body: string,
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
	socket.receive({
		type: "baseline_sync_batch",
		live_id: liveId,
		epoch,
		baseline_sync_attempt: "1",
		index: 0,
		rows: [{ row_key: ROW_KEY, values: ["1", body] }],
	});
	socket.receive({
		type: "baseline_sync_end",
		live_id: liveId,
		epoch,
		baseline_sync_attempt: "1",
		batch_count: 1,
	});
}

function publicJwk(key: FixtureKey) {
	return {
		kid: key.kid,
		kty: "EC",
		crv: "P-256",
		x: key.x,
		y: key.y,
		alg: "HPKE-P256-SHA256-A256GCM",
		use: "enc",
	};
}

function jwt(exp: number): string {
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "RS256" })}.${encode({ exp })}.c2ln`;
}

function messagesByOwner(owner: string): RawSqlQuery<MessageRow> {
	return rawSql<MessageRow>(
		"select id, body from messages where owner = $1",
		[owner],
	);
}

function encodeSecret(key: Uint8Array): string {
	return `nrt_live_1${base64Url(key)}`;
}

function base64Url(value: Uint8Array): string {
	let binary = "";
	for (const byte of value) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

async function flushWebCrypto(done?: () => boolean): Promise<void> {
	// Capability refresh performs one digest and one encryption before sending
	// the renewal frame; Web Crypto completes outside Vitest's fake timer queue.
	await crypto.subtle.digest("SHA-256", new Uint8Array());
	await crypto.subtle.digest("SHA-256", new Uint8Array());
	await Promise.resolve();
	// Under load from parallel test files, two round trips may not be enough.
	for (let attempt = 0; done && !done() && attempt < 100; attempt += 1) {
		await crypto.subtle.digest("SHA-256", new Uint8Array());
	}
}
