import type {
	AutoRenewingSubscription,
	AutoRenewOptions,
	LiveQueryChange,
	LiveQueryState,
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	OnDemandLiveQueryOptions,
	OnDemandLiveQuerySubscription,
	PostgreSQLParsers,
	QuerySealer,
	RawLiveQueryOptions,
	RawLiveQueryRow,
	RawLiveQuerySubscription,
	RawLiveQueryUpdate,
	RealtimeClient,
	RealtimeLogEntry,
	SealedLiveQuery,
} from "@neon/realtime/client";
import {
	createRealtimeClient,
	defineParsers,
	pgTypeOids,
	QueryRefreshController,
} from "@neon/realtime/client";
import { collectionOptions, createCollection, DbClient } from "@tanstack/db";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
	type RealtimeCollectionUtils,
	realtimeCollectionOptions,
	tanstackParsers,
} from "./index.js";

interface MessageRow {
	readonly id: number;
	readonly title: string;
}

const cleanups: Array<() => Promise<void>> = [];

function parseSafeInt8Number(value: string): number {
	const number = Number(value);
	if (!Number.isSafeInteger(number)) {
		throw new RangeError(
			"int8 value exceeds JavaScript's safe integer range",
		);
	}
	return number;
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Realtime TanStack DB collection", () => {
	it.each([
		"1",
		String(Number.MAX_SAFE_INTEGER),
		String(Number.MIN_SAFE_INTEGER),
	])("loads int8 number keys and counts using a matching parser (%s)", async (id) => {
		const wire = wireClient(
			defineParsers({
				...tanstackParsers,
				[pgTypeOids.int8]: parseSafeInt8Number,
			}),
		);
		const collection = createCollection(
			realtimeCollectionOptions({
				id: "number-representations",
				client: wire.client,
				query: query<{ id: number; title: string; total: number }>(
					"numbers",
				),
				getKey: (row) => row.id,
			}),
		);
		cleanups.push(async () => {
			await collection.cleanup();
			wire.client.close();
		});
		const preload = collection.preload();
		wire.baseline(pgTypeOids.int8, id, "42");
		await preload;

		expect(collection.status).toBe("ready");
		expect(collection.get(Number(id))).toMatchObject({
			id: Number(id),
			total: 42,
		});
	});

	it.each([
		"9007199254740992",
		"9007199254740993",
		"-9007199254740992",
	])("reports an unsafe int8 through the real client instead of rounding it (%s)", async (id) => {
		const wire = wireClient(
			defineParsers({
				...tanstackParsers,
				[pgTypeOids.int8]: parseSafeInt8Number,
			}),
		);
		const subscription = wire.client.subscribe(
			query<{ id: number; title: string }>("unsafe-number"),
		);
		cleanups.push(async () => wire.client.close());
		wire.baseline(pgTypeOids.int8, id);

		await eventually(() => {
			expect(subscription.getState()).toMatchObject({
				status: "error",
				error: { code: "parser_error" },
			});
		});
		expect(subscription.getSnapshot().data ?? []).toEqual([]);
	});

	it.each([
		{ oid: 20, text: "9223372036854775807", value: 9223372036854775807n },
		{ oid: 23, text: "2147483647", value: 2147483647 },
	])("loads OID $oid values with the documented parser and string key", async ({
		oid,
		text,
		value,
	}) => {
		const wire = wireClient(tanstackParsers);
		const collection = createCollection(
			realtimeCollectionOptions({
				id: "integer-representations",
				client: wire.client,
				query: query<{ id: bigint | number; title: string }>("integer"),
				getKey: (row) => String(row.id),
			}),
		);
		cleanups.push(async () => {
			await collection.cleanup();
			wire.client.close();
		});
		const preload = collection.preload();
		wire.baseline(oid, text);
		await preload;

		expect(collection.status).toBe("ready");
		expect(collection.get(text)).toMatchObject({ id: value });
	});

	it("ignores moves in its unordered keyed collection without deleting rows", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([
			{ rowId: "a", row: { id: 1, title: "a" } },
			{ rowId: "b", row: { id: 2, title: "b" } },
		]);
		await preload;
		client
			.latest()
			.batch([{ type: "move", rowId: "b", afterRowId: null }], ["42"]);
		await expect(collection.utils.awaitTxId("42")).resolves.toBe(true);
		expect(collection.get(1)).toMatchObject({ title: "a" });
		expect(collection.get(2)).toMatchObject({ title: "b" });
		client.latest().batch(
			[
				{
					type: "upsert",
					rowId: "a",
					row: { id: 1, title: "updated" },
				},
				{ type: "remove", rowId: "b" },
				{ type: "upsert", rowId: "c", row: { id: 3, title: "c" } },
				{ type: "move", rowId: "c", afterRowId: null },
			],
			["43"],
		);
		await eventually(() => {
			expect(collection.get(1)).toMatchObject({ title: "updated" });
			expect(collection.has(2)).toBe(false);
			expect(collection.get(3)).toMatchObject({ title: "c" });
		});
	});

	it("confirms real-client no-op progress after queuing preceding authoritative changes", async () => {
		const wire = wireClient();
		let startMutation!: () => void;
		const mutationStarted = new Promise<void>((resolve) => {
			startMutation = resolve;
		});
		const collection = createCollection(
			realtimeCollectionOptions({
				id: "progress-messages",
				client: wire.client,
				query: query("progress"),
				getKey: (message) => message.id,
				onUpdate: async ({ collection: current }) => {
					startMutation();
					await current.utils.awaitTxId("44");
				},
			}),
		);
		cleanups.push(async () => {
			await collection.cleanup();
			wire.client.close();
		});
		const preload = collection.preload();
		wire.baseline();
		await preload;
		const changes = vi.fn();
		const listener = collection.subscribeChanges(changes, {
			includeInitialState: false,
		});

		const noOp = collection.utils.awaitTxId("42");
		wire.receive({
			type: "progress",
			mvcc: { xmin: "43", xmax: "43", xip: [] },
		});
		await expect(noOp).resolves.toBe(true);
		await expect(collection.utils.awaitTxId("41")).resolves.toBe(true);
		expect(changes).not.toHaveBeenCalled();
		expect(collection.get(1)).toMatchObject({ title: "before" });

		const mutation = collection.update(1, (draft) => {
			draft.title = "optimistic";
		});
		await mutationStarted;
		expect(collection.get(1)).toMatchObject({ title: "optimistic" });
		wire.receive({ type: "open", publication_id: "change" });
		wire.receive({
			type: "keyed_results",
			publication_id: "change",
			index: 0,
			txids: ["43"],
			targets: [{ live_id: "1", epoch: "1", sequence: "1" }],
			changes: [
				{
					op: "upsert",
					row_key: "a".repeat(64),
					values: ["1", "authoritative"],
				},
			],
		});
		wire.receive({
			type: "commit",
			publication_id: "change",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
		wire.receive({
			type: "progress",
			mvcc: { xmin: "45", xmax: "45", xip: [] },
		});
		await mutation.when("settled");
		await eventually(() =>
			expect(collection.get(1)).toMatchObject({ title: "authoritative" }),
		);

		const cancelled = expect(
			collection.utils.awaitTxId("100"),
		).rejects.toThrow("cleaned up");
		listener.unsubscribe();
		await collection.cleanup();
		await cancelled;
	});

	it("installs rows and changes as authoritative collection state", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		expectTypeOf(collection.utils).toEqualTypeOf<RealtimeCollectionUtils>();
		const preload = collection.preload();
		expect(collection.status).toBe("loading");

		client.latest().reset([
			{ rowId: "a", row: { id: 1, title: "one" } },
			{ rowId: "b", row: { id: 2, title: "two" } },
		]);
		await preload;

		expect(collection.status).toBe("ready");
		expect(collection.get(1)).toMatchObject({ id: 1, title: "one" });
		expect(collection.get(2)).toMatchObject({ id: 2, title: "two" });

		const matched = collection.utils.awaitTxId("42");
		expect(client.latest().awaitedTransactions).toEqual([
			{ txid: "42", timeout: undefined },
		]);
		client.latest().batch(
			[
				{
					type: "upsert",
					rowId: "a",
					row: { id: 1, title: "updated" },
				},
				{ type: "remove", rowId: "b" },
				{ type: "upsert", rowId: "c", row: { id: 3, title: "three" } },
			],
			["42"],
		);

		await expect(matched).resolves.toBe(true);
		await eventually(() => {
			expect(collection.get(1)).toMatchObject({
				id: 1,
				title: "updated",
			});
			expect(collection.has(2)).toBe(false);
			expect(collection.get(3)).toMatchObject({ id: 3, title: "three" });
		});
	});

	it("applies an update whose rows exchange collection keys as a whole", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([
			{ rowId: "a", row: { id: 1, title: "a" } },
			{ rowId: "b", row: { id: 2, title: "b" } },
			{ rowId: "c", row: { id: 3, title: "c" } },
		]);
		await preload;

		// Row IDs a and b swap their IDs, and c takes the ID d gives up.
		client.latest().batch(
			[
				{ type: "upsert", rowId: "a", row: { id: 2, title: "a" } },
				{ type: "upsert", rowId: "b", row: { id: 1, title: "b" } },
				{ type: "upsert", rowId: "d", row: { id: 4, title: "d" } },
			],
			["42"],
		);
		await expect(collection.utils.awaitTxId("42")).resolves.toBe(true);
		client.latest().batch(
			[
				{ type: "remove", rowId: "d" },
				{ type: "upsert", rowId: "c", row: { id: 4, title: "c" } },
			],
			["43"],
		);
		await expect(collection.utils.awaitTxId("43")).resolves.toBe(true);

		await eventually(() => {
			expect(collection.get(1)).toMatchObject({ title: "b" });
			expect(collection.get(2)).toMatchObject({ title: "a" });
			expect(collection.has(3)).toBe(false);
			expect(collection.get(4)).toMatchObject({ title: "c" });
		});
		expect(collection.health.error).toBeNull();
	});

	it("stops without writing an update that leaves one key with two rows", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([
			{ rowId: "a", row: { id: 1, title: "a" } },
			{ rowId: "b", row: { id: 2, title: "b" } },
		]);
		await preload;

		client.latest().batch(
			[
				{ type: "upsert", rowId: "c", row: { id: 3, title: "c" } },
				{ type: "upsert", rowId: "a", row: { id: 2, title: "a" } },
			],
			["42"],
		);

		expect(collection.health.error?.cause).toMatchObject({
			message: "Realtime upserted an existing key: 2",
		});
		expect(collection.get(1)).toMatchObject({ title: "a" });
		expect(collection.get(2)).toMatchObject({ title: "b" });
		expect(collection.has(3)).toBe(false);
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("remembers transactions that arrive before awaitTxId", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;

		client
			.latest()
			.batch(
				[{ type: "upsert", rowId: "a", row: { id: 1, title: "two" } }],
				["18446744073709551614"],
			);

		await expect(
			collection.utils.awaitTxId("18446744073709551614"),
		).resolves.toBe(true);
	});

	it("lets mutation handlers explicitly await their streamed transaction", async () => {
		const client = new TestClient<MessageRow>();
		let handlerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			handlerStarted = resolve;
		});
		const collection = createCollection(
			realtimeCollectionOptions({
				id: "mutable-messages",
				client,
				query: query("query-1"),
				getKey: (message) => message.id,
				onUpdate: async ({ collection: currentCollection }) => {
					handlerStarted();
					await currentCollection.utils.awaitTxId("77");
				},
			}),
		);
		cleanups.push(() => collection.cleanup());
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;

		const mutation = collection.update(1, (draft) => {
			draft.title = "optimistic";
		});
		await started;
		client.latest().batch(
			[
				{
					type: "upsert",
					rowId: "a",
					row: { id: 1, title: "authoritative" },
				},
			],
			["77"],
		);

		await mutation.when("settled");
		await eventually(() => {
			expect(collection.get(1)).toMatchObject({ title: "authoritative" });
		});
	});

	it.each([
		"connecting",
		"stale",
	] as const)("reports recoverable Realtime %s state through collection health", async (status) => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;

		client.latest().state({ status, error: undefined });

		expect(collection.status).toBe("ready");
		expect(collection.get(1)).toMatchObject({ title: "one" });
		expect(collection.health.failureReason).toMatchObject({
			cause: expect.objectContaining({
				name: "RealtimeSyncInterruptedError",
			}),
		});
		expect(collection.health.error).toBeNull();

		client.latest().state({ status: "live", error: undefined });

		expect(collection.health.failureReason).toBeNull();
	});

	it("reports an interruption that begins while a snapshot is waiting to apply", async () => {
		const client = new TestClient<MessageRow>();
		let startPersistence!: () => void;
		const persistenceStarted = new Promise<void>((resolve) => {
			startPersistence = resolve;
		});
		let finishPersistence!: () => void;
		const persistenceFinished = new Promise<void>((resolve) => {
			finishPersistence = resolve;
		});
		const collection = createCollection(
			realtimeCollectionOptions({
				id: "delayed-snapshot-messages",
				client,
				query: query("query-1"),
				getKey: (message) => message.id,
				onUpdate: async () => {
					startPersistence();
					await persistenceFinished;
				},
			}),
		);
		cleanups.push(() => collection.cleanup());
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;

		const mutation = collection.update(1, (draft) => {
			draft.title = "optimistic";
		});
		await persistenceStarted;
		const reload = collection.reload();
		client
			.latest()
			.reset([{ rowId: "a", row: { id: 1, title: "authoritative" } }]);
		client.latest().state({ status: "connecting", error: undefined });

		finishPersistence();
		await Promise.all([mutation.when("settled"), reload]);

		expect(collection.status).toBe("ready");
		expect(collection.health.failureReason).toMatchObject({
			cause: expect.objectContaining({
				name: "RealtimeSyncInterruptedError",
			}),
		});

		client.latest().state({ status: "live", error: undefined });
		expect(collection.health.failureReason).toBeNull();
	});

	it("fails the initial load on a terminal Realtime error", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		const failure = liveError("ACCESS_DENIED");

		client.latest().state({ status: "error", error: failure });

		await expect(preload).rejects.toBe(failure);
		expect(collection.status).toBe("error");
		expect(collection.health.error?.cause).toBe(failure);
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("fails when Realtime is terminal before listeners are installed", async () => {
		const failure = liveError("ACCESS_DENIED");
		const client = new TestClient<MessageRow>({
			status: "error",
			error: failure,
		});
		const collection = createTestCollection(client);

		await expect(collection.preload()).rejects.toBe(failure);
		expect(collection.status).toBe("error");
		expect(collection.health.error?.cause).toBe(failure);
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("fails the initial load when the shared Realtime client closes", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();

		client.latest().state({ status: "closed", error: undefined });

		await expect(preload).rejects.toMatchObject({
			name: "RealtimeSubscriptionClosedError",
		});
		expect(collection.status).toBe("error");
		expect(collection.health.error?.cause).toMatchObject({
			name: "RealtimeSubscriptionClosedError",
		});
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("keeps ready rows visible when Realtime stops terminally", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;
		const failure = liveError("ACCESS_DENIED");

		client.latest().state({ status: "error", error: failure });

		expect(collection.status).toBe("ready");
		expect(collection.get(1)).toMatchObject({ title: "one" });
		expect(collection.health.error?.cause).toBe(failure);
		expect(collection.health.failureReason).toBeNull();
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("still rejects unknown removals for an eager collection", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;

		client.latest().batch([{ type: "remove", rowId: "unseen" }], ["42"]);

		expect(collection.health.error?.message).toBe(
			"Realtime deleted an unknown row ID: unseen",
		);
		expect(collection.get(1)?.title).toBe("one");
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("reloads a failed collection from a fresh authoritative snapshot", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([
			{ rowId: "a", row: { id: 1, title: "one" } },
			{ rowId: "b", row: { id: 2, title: "removed" } },
		]);
		await preload;
		client.latest().state({
			status: "error",
			error: liveError("BACKEND_UNAVAILABLE"),
		});

		const reload = collection.reload();
		expect(client.subscriptions).toHaveLength(2);
		expect(collection.status).toBe("ready");
		expect(collection.get(2)).toMatchObject({ title: "removed" });

		client
			.latest()
			.reset([{ rowId: "c", row: { id: 3, title: "replacement" } }]);
		await reload;

		expect(collection.has(1)).toBe(false);
		expect(collection.has(2)).toBe(false);
		expect(collection.get(3)).toMatchObject({ title: "replacement" });
		expect(collection.health.error).toBeNull();
	});

	it("stops when query refresh returns a different query", async () => {
		const client = new TestClient<MessageRow>();
		const replacement = {
			...query("query-2"),
			queryFingerprint: "22".repeat(32),
		};
		const collection = createTestCollection(
			client,
			query("query-1", 9),
			async () => replacement,
		);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;

		await eventually(() => {
			expect(collection.health.error?.message).toBe(
				"Live-query renewal must be for the same query",
			);
		});
		expect(collection.status).toBe("ready");
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("renews expiring query without changing the collection API", async () => {
		const client = new TestClient<MessageRow>();
		const replacement = query("query-2", 3_000);
		const refreshQuery = vi.fn(async () => replacement);
		const collection = createTestCollection(
			client,
			query("query-1", 9),
			refreshQuery,
		);
		void collection.preload();

		await eventually(() => expect(refreshQuery).toHaveBeenCalledOnce());

		expect(client.latest().renewals).toEqual([replacement]);
	});

	it("uses the subscription diagnostic context for query refreshes", async () => {
		vi.stubGlobal("WebSocket", SilentWebSocket);
		const entries: RealtimeLogEntry[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => entries.push(entry),
		});
		const collection = createCollection(
			realtimeCollectionOptions({
				id: "diagnostic-messages",
				client,
				query: query("query-1", 9),
				refreshQuery: async () => query("query-2"),
				getKey: (message) => message.id,
			}),
		);
		cleanups.push(async () => {
			await collection.cleanup();
			client.close();
		});
		void collection.preload();

		await eventually(() =>
			expect(
				entries.some(
					(entry) =>
						entry.event === "query_refresh_callback_succeeded",
				),
			).toBe(true),
		);
		const started = entries.find(
			(entry) => entry.event === "subscription_started",
		);
		if (started?.event !== "subscription_started") {
			throw new Error("Missing subscription diagnostics");
		}
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					event: "query_refresh_scheduled",
					subscriptionId: started.subscriptionId,
				}),
				expect.objectContaining({
					event: "query_refresh_callback_started",
					subscriptionId: started.subscriptionId,
				}),
				expect.objectContaining({
					event: "query_refresh_callback_succeeded",
					subscriptionId: started.subscriptionId,
				}),
			]),
		);
	});

	it("hydrates provisional rows and replaces them with the first reset", async () => {
		const client = new TestClient<MessageRow>();
		const descriptor = collectionOptions(
			realtimeCollectionOptions({
				id: "hydrated-messages",
				client,
				query: query("query-1"),
				getKey: (message) => message.id,
			}),
		);
		const serverDb = new DbClient();
		const serverCollection = serverDb.collection(descriptor, {
			initialData: [{ id: 1, title: "server" }],
		});
		const state = serverDb.dehydrate();
		const browserDb = new DbClient();
		browserDb.hydrate(state);
		const browserCollection = browserDb.collection(descriptor);
		cleanups.push(() => serverCollection.cleanup());
		cleanups.push(() => browserCollection.cleanup());

		expect(browserCollection.get(1)).toMatchObject({ title: "server" });
		expect(client.subscriptions).toHaveLength(0);

		const preload = browserCollection.preload();
		client.latest().reset([
			{ rowId: "a", row: { id: 1, title: "authoritative" } },
			{ rowId: "b", row: { id: 2, title: "new" } },
		]);
		await preload;

		expect(browserCollection.get(1)).toMatchObject({
			title: "authoritative",
		});
		expect(browserCollection.get(2)).toMatchObject({ title: "new" });
		expect(browserCollection.status).toBe("ready");
	});

	it("times out unmatched transactions and rejects waiters on cleanup", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		void collection.preload();

		await expect(collection.utils.awaitTxId("9", 1)).rejects.toThrow(
			"Timed out waiting for live-query transaction 9",
		);
		const pending = collection.utils.awaitTxId("10", 10_000);
		await collection.cleanup();
		await expect(pending).rejects.toThrow("cleaned up");
		expect(client.latest().unsubscribed).toBe(true);
	});

	it("preserves terminal Realtime errors for transaction waiters", async () => {
		const client = new TestClient<MessageRow>();
		const collection = createTestCollection(client);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;
		const pending = collection.utils.awaitTxId("10");
		const failure = liveError("ACCESS_DENIED");

		client.latest().state({ status: "error", error: failure });

		await expect(pending).rejects.toBe(failure);
		await expect(collection.utils.awaitTxId("11")).rejects.toBe(failure);
	});

	it.each([
		"after cleanup",
		"on reload",
	] as const)("subscribes with the newest renewed query %s", async (restart) => {
		const client = new TestClient<MessageRow>();
		const renewed = query("query-2");
		const refreshQuery = vi.fn(async () => renewed);
		const collection = createTestCollection(
			client,
			query("query-1", 9),
			refreshQuery,
		);
		const preload = collection.preload();
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
		await preload;
		await eventually(() =>
			expect(client.latest().renewals).toEqual([renewed]),
		);

		let restarted: Promise<void>;
		if (restart === "after cleanup") {
			await collection.cleanup();
			restarted = collection.preload();
		} else {
			restarted = collection.reload();
		}

		expect(client.subscriptions).toHaveLength(2);
		expect(client.latest().query).toBe(renewed);
		client.latest().reset([{ rowId: "a", row: { id: 1, title: "two" } }]);
		await restarted;
		expect(collection.get(1)).toMatchObject({ title: "two" });
		expect(refreshQuery).toHaveBeenCalledOnce();
	});

	describe("awaitTxId before the collection starts syncing", () => {
		it("waits for synchronization to start", async () => {
			const client = new TestClient<MessageRow>();
			const collection = createTestCollection(client);

			const confirmed = collection.utils.awaitTxId("42", 10_000);
			expect(client.subscriptions).toHaveLength(0);
			const preload = collection.preload();
			client
				.latest()
				.reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
			await preload;
			client.latest().batch(
				[
					{
						type: "upsert",
						rowId: "a",
						row: { id: 1, title: "two" },
					},
				],
				["42"],
			);

			await expect(confirmed).resolves.toBe(true);
			const [awaited] = client.latest().awaitedTransactions;
			expect(awaited?.txid).toBe("42");
			expect(awaited?.timeout).toBeLessThanOrEqual(10_000);
		});

		it("normalizes the transaction ID before synchronization starts", async () => {
			const client = new TestClient<MessageRow>();
			const collection = createTestCollection(client);
			const confirmed = collection.utils.awaitTxId("00042", 10_000);

			const preload = collection.preload();
			client
				.latest()
				.reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
			await preload;
			client.latest().batch([], ["42"]);

			await expect(confirmed).resolves.toBe(true);
			expect(client.latest().awaitedTransactions[0]?.txid).toBe("42");
		});

		it("uses a monotonic clock for the remaining timeout", async () => {
			vi.spyOn(Date, "now")
				.mockReturnValueOnce(10_000)
				.mockReturnValue(100_000);
			const client = new TestClient<MessageRow>();
			const collection = createTestCollection(client);
			const confirmed = collection.utils.awaitTxId("41", 10_000);

			const preload = collection.preload();
			client
				.latest()
				.reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
			await preload;

			const remaining = client.latest().awaitedTransactions[0]?.timeout;
			expect(remaining).toBeGreaterThan(9_000);
			expect(remaining).toBeLessThanOrEqual(10_000);
			client.latest().batch([], ["41"]);
			await expect(confirmed).resolves.toBe(true);
		});

		it("times out within the supplied timeout", async () => {
			const client = new TestClient<MessageRow>();
			const collection = createTestCollection(client);

			await expect(collection.utils.awaitTxId("9", 1)).rejects.toThrow(
				"Timed out waiting for live-query transaction 9",
			);
			expect(client.subscriptions).toHaveLength(0);
		});

		it.each([
			["not-a-txid", 10, "transaction ID must be a decimal string"],
			["18446744073709551616", 10, "transaction ID exceeds uint64"],
			["42", -1, "transaction timeout must be a non-negative number"],
			[
				"42",
				Number.NaN,
				"transaction timeout must be a non-negative number",
			],
			[
				"42",
				Number.POSITIVE_INFINITY,
				"transaction timeout must be a non-negative number",
			],
		] as const)("rejects invalid wait arguments before synchronization (%s, %s)", async (txid, timeout, message) => {
			const client = new TestClient<MessageRow>();
			const collection = createTestCollection(client);

			await expect(
				collection.utils.awaitTxId(txid, timeout),
			).rejects.toThrow(message);
			expect(client.subscriptions).toHaveLength(0);
		});

		it("rejects when synchronization fails as it starts", async () => {
			const failure = liveError("ACCESS_DENIED");
			const client = new TestClient<MessageRow>({
				status: "error",
				error: failure,
			});
			const collection = createTestCollection(client);
			const pending = collection.utils.awaitTxId("12");

			await expect(collection.preload()).rejects.toBe(failure);
			await expect(pending).rejects.toBe(failure);
		});

		it("rejects pending and later waits when subscription setup throws", async () => {
			const { client } = wireClient();
			client.close();
			const collection = createTestCollection(client);
			const first = collection.utils.awaitTxId("13", 100).catch(identity);
			const second = collection.utils
				.awaitTxId("14", 100)
				.catch(identity);

			const failure = await collection.preload().catch(identity);

			expect(failure).toMatchObject({
				message: "Realtime client is closed",
			});
			expect(await first).toBe(failure);
			expect(await second).toBe(failure);
			await expect(collection.utils.awaitTxId("15")).rejects.toBe(
				failure,
			);
		});

		it("clears a setup failure when the collection is cleaned up", async () => {
			const failure = new Error("Subscription setup failed");
			const client = new TestClient<MessageRow>(undefined, [failure]);
			const collection = createTestCollection(client);
			const failedWait = collection.utils.awaitTxId("17", 100);

			await expect(collection.preload()).rejects.toBe(failure);
			await expect(failedWait).rejects.toBe(failure);
			await collection.cleanup();

			const confirmed = collection.utils.awaitTxId("18", 10_000);
			const preload = collection.preload();
			client
				.latest()
				.reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
			await preload;
			client.latest().batch([], ["18"]);
			await expect(confirmed).resolves.toBe(true);
		});

		it("continues waiting across cleanup before synchronization starts", async () => {
			const client = new TestClient<MessageRow>();
			const collection = createTestCollection(client);
			const confirmed = collection.utils.awaitTxId("16", 10_000);

			await collection.cleanup();
			const preload = collection.preload();
			client
				.latest()
				.reset([{ rowId: "a", row: { id: 1, title: "one" } }]);
			await preload;
			client.latest().batch([], ["16"]);

			await expect(confirmed).resolves.toBe(true);
		});
	});
});

function createTestCollection(
	client: RealtimeClient,
	currentQuery = query("query-1"),
	refreshQuery?: () => Promise<SealedLiveQuery<MessageRow>>,
) {
	const collection = createCollection(
		realtimeCollectionOptions({
			id: "messages",
			client,
			query: currentQuery,
			refreshQuery,
			getKey: (message) => message.id,
		}),
	);
	cleanups.push(() => collection.cleanup());
	return collection;
}

function identity<T>(value: T): T {
	return value;
}

/** Fake transport only: subscriptions, decoding, and reconciliation are real. */
function wireClient(parsers?: PostgreSQLParsers) {
	const listeners = new Map<
		string,
		(event: { readonly data: unknown }) => void
	>();
	class FakeWebSocket {
		readyState = 1;
		addEventListener(
			type: string,
			listener: (event: { readonly data: unknown }) => void,
		) {
			listeners.set(type, listener);
		}
		send = vi.fn();
		close() {
			this.readyState = 3;
		}
	}
	vi.stubGlobal("WebSocket", FakeWebSocket);
	const client = createRealtimeClient({
		url: "ws://live.test",
		parsers,
	});
	const receive = (message: object) => {
		listeners.get("message")?.({ data: JSON.stringify(message) });
	};
	return {
		client,
		receive,
		baseline: (idTypeOid = 23, id = "1", total?: string) => {
			receive({ type: "ready" });
			receive({
				type: "subscribed",
				request_id: "1",
				live_id: "1",
				epoch: "1",
				first_sequence: "1",
				columns: [
					{
						name: "id",
						type_oid: idTypeOid,
						typmod: -1,
						codec: "pg_text",
					},
					{
						name: "title",
						type_oid: 25,
						typmod: -1,
						codec: "pg_text",
					},
					...(total === undefined
						? []
						: [
								{
									name: "total",
									type_oid: 20,
									typmod: -1,
									codec: "pg_text",
								},
							]),
				],
			});
			const target = {
				live_id: "1",
				epoch: "1",
				baseline_sync_attempt: "1",
			};
			receive({
				type: "baseline_sync_start",
				scope: { kind: "all" },
				...target,
				mvcc: { xmin: "1", xmax: "2", xip: [] },
			});
			receive({
				type: "baseline_sync_batch",
				...target,
				index: 0,
				rows: [
					{
						row_key: "a".repeat(64),
						values: [
							id,
							"before",
							...(total === undefined ? [] : [total]),
						],
					},
				],
			});
			receive({ type: "baseline_sync_end", ...target, batch_count: 1 });
		},
	};
}

class TestClient<Row extends object> implements RealtimeClient {
	subscribePaginated: RealtimeClient["subscribePaginated"] = () => {
		throw new Error("Test client does not support paginated subscriptions");
	};

	readonly subscriptions: TestRawSubscription<Row>[] = [];
	constructor(
		private readonly initialState: LiveQueryState = {
			status: "connecting",
			error: undefined,
		},
		private readonly subscribeFailures: Error[] = [],
	) {}

	subscribe<CurrentRow>(
		options: OnDemandLiveQueryOptions<CurrentRow> &
			AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<OnDemandLiveQuerySubscription<CurrentRow>>;
	subscribe<CurrentRow>(
		options: MaterializedLiveQueryOptions<CurrentRow> &
			AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<MaterializedLiveQuerySubscription<CurrentRow>>;
	subscribe<CurrentRow>(
		options: { materialize: false } & AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<CurrentRow>>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow>,
		options: OnDemandLiveQueryOptions<CurrentRow> &
			AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<OnDemandLiveQuerySubscription<CurrentRow>>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow>,
		options: OnDemandLiveQueryOptions<CurrentRow>,
	): OnDemandLiveQuerySubscription<CurrentRow>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow>,
		options: MaterializedLiveQueryOptions<CurrentRow> &
			AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<MaterializedLiveQuerySubscription<CurrentRow>>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow>,
		options: RawLiveQueryOptions<CurrentRow> & AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<CurrentRow>>;

	subscribe<CurrentRow>(
		_query: SealedLiveQuery<CurrentRow>,
		_options?: MaterializedLiveQueryOptions<CurrentRow>,
	): MaterializedLiveQuerySubscription<CurrentRow>;
	subscribe<CurrentRow>(
		_query: SealedLiveQuery<CurrentRow>,
		_options: RawLiveQueryOptions<CurrentRow>,
	): RawLiveQuerySubscription<CurrentRow>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow> | AutoRenewOptions<CurrentRow>,
		options?:
			| MaterializedLiveQueryOptions<CurrentRow>
			| RawLiveQueryOptions<CurrentRow>
			| OnDemandLiveQueryOptions<CurrentRow>,
	):
		| MaterializedLiveQuerySubscription<CurrentRow>
		| RawLiveQuerySubscription<CurrentRow>
		| OnDemandLiveQuerySubscription<CurrentRow> {
		if (!("capability" in query))
			throw new Error("Test client expects an explicit sealed query");
		const failure = this.subscribeFailures.shift();
		if (failure) throw failure;
		if (options?.materialize !== false || options?.mode === "on-demand") {
			throw new Error("Test client expects a raw subscription");
		}
		const subscription = new TestRawSubscription<CurrentRow>(
			query,
			this.initialState,
			options.sealer,
		);
		this.subscriptions.push(
			subscription as unknown as TestRawSubscription<Row>,
		);
		return subscription;
	}

	latest(): TestRawSubscription<Row> {
		const subscription = this.subscriptions.at(-1);
		if (!subscription) throw new Error("Expected a subscription");
		return subscription;
	}

	preconnect(): void {}

	close(): void {}
}

class TestRawSubscription<Row> implements RawLiveQuerySubscription<Row> {
	getColumns = () => undefined;
	private readonly appliedTxids = new Set<string>();
	private readonly txWaiters = new Map<
		string,
		Set<{
			resolve: () => void;
			reject: (error: Error) => void;
			timer?: ReturnType<typeof setTimeout>;
		}>
	>();
	private readonly updateListeners = new Set<
		(update: RawLiveQueryUpdate<Row>) => void
	>();
	private readonly stateListeners = new Set<
		(state: LiveQueryState) => void
	>();
	readonly renewals: SealedLiveQuery<Row>[] = [];
	readonly awaitedTransactions: Array<{
		readonly txid: string;
		readonly timeout: number | undefined;
	}> = [];
	unsubscribed = false;
	private currentState: LiveQueryState;
	private readonly refresh: QueryRefreshController<Row>;

	constructor(
		readonly query: SealedLiveQuery<Row>,
		initialState: LiveQueryState,
		sealer?: QuerySealer<Row>,
	) {
		this.currentState = initialState;
		this.refresh = new QueryRefreshController({
			query,
			refreshQuery: sealer?.seal,
			renewSubscription: (replacement) => this.renew(replacement),
			onRefreshExhausted: (error) =>
				this.state({
					status: "error",
					error: Object.assign(
						error instanceof Error
							? error
							: new Error(String(error)),
						{ code: "QUERY_REFRESH_FAILED", retryable: false },
					),
				}),
			subscription: this,
		});
	}

	getState = (): LiveQueryState => this.currentState;

	onUpdate = (
		listener: (update: RawLiveQueryUpdate<Row>) => void,
	): (() => void) => add(this.updateListeners, listener);

	onStateChange = (listener: (state: LiveQueryState) => void): (() => void) =>
		add(this.stateListeners, listener);

	awaitTxId = async (txid: string, timeout?: number): Promise<void> => {
		this.awaitedTransactions.push({ txid, timeout });
		if (this.appliedTxids.has(txid)) return;
		return new Promise<void>((resolve, reject) => {
			const waiter = {
				resolve,
				reject,
				timer:
					timeout === undefined
						? undefined
						: setTimeout(() => {
								this.txWaiters.get(txid)?.delete(waiter);
								reject(
									new Error(
										`Timed out waiting for live-query transaction ${txid}`,
									),
								);
							}, timeout),
			};
			const waiters = this.txWaiters.get(txid) ?? new Set();
			waiters.add(waiter);
			this.txWaiters.set(txid, waiters);
		});
	};

	renew = async (query: SealedLiveQuery<Row>): Promise<void> => {
		this.renewals.push(query);
		this.state({ status: "connecting", error: undefined });
	};

	autoRenew = (): (() => void) => {
		this.refresh.start();
		return () => this.refresh.stop();
	};

	unsubscribe = (): void => {
		this.refresh.stop();
		this.unsubscribed = true;
		this.currentState = { status: "closed", error: undefined };
		this.rejectWaiters(new Error("Live-query subscription is closed"));
	};

	private rejectWaiters(error: Error): void {
		for (const waiters of this.txWaiters.values()) {
			for (const waiter of waiters) {
				if (waiter.timer !== undefined) clearTimeout(waiter.timer);
				waiter.reject(error);
			}
		}
		this.txWaiters.clear();
	}

	reset(rows: readonly RawLiveQueryRow<Row>[]): void {
		this.currentState = { status: "live", error: undefined };
		for (const listener of this.stateListeners) listener(this.currentState);
		const update = { type: "rows", rows } as const;
		for (const listener of this.updateListeners) listener(update);
	}

	batch(
		changes: readonly LiveQueryChange<Row>[],
		txids: readonly string[],
	): void {
		const update = {
			type: "changes",
			changes,
			batch: { txids },
		} as const;
		for (const listener of this.updateListeners) listener(update);
		for (const txid of txids) {
			this.appliedTxids.add(txid);
			for (const waiter of this.txWaiters.get(txid) ?? []) {
				if (waiter.timer !== undefined) clearTimeout(waiter.timer);
				waiter.resolve();
			}
			this.txWaiters.delete(txid);
		}
	}

	state(state: LiveQueryState): void {
		if (state.status === "error") this.rejectWaiters(state.error);
		else if (state.status === "closed") {
			this.rejectWaiters(new Error("Live-query subscription is closed"));
		}
		this.currentState = state;
		for (const listener of this.stateListeners) listener(state);
	}
}

class SilentWebSocket {
	readyState = 0;

	addEventListener(): void {}

	send(): void {}

	close(): void {
		this.readyState = 3;
	}
}

function query<Row = MessageRow>(
	queryId: string,
	secondsFromNow = 3_000,
): SealedLiveQuery<Row> {
	return {
		capability: compactJwe(queryId),
		queryFingerprint: "11".repeat(32),
		expiresAt: Date.now() + secondsFromNow * 1_000,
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

function liveError(code: string) {
	return Object.assign(new Error(`Realtime error: ${code}`), {
		code,
		retryable: false,
	});
}

function add<Listener>(
	listeners: Set<Listener>,
	listener: Listener,
): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

async function eventually(assertion: () => void): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 30; attempt += 1) {
		try {
			assertion();
			return;
		} catch (error) {
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}
	throw lastError;
}
