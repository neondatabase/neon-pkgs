import {
	createRealtimeClient,
	type NonEmptyArray,
	type SealedLiveQuery,
	type SealedSubset,
	type WebSocketLike,
} from "@neon/realtime/client";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { afterEach, describe, expect, it, vi } from "vitest";

import { realtimeCollectionOptions } from "./collection-options.js";
import type { SealSubsetFn } from "./subset-loader.js";

interface Row {
	id: number;
	title: string;
}
type Listener = (() => void) | ((event: { data: unknown }) => void);
class Socket implements WebSocketLike {
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	private listeners = new Map<string, Listener>();
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(
		type: "message",
		listener: (event: { data: unknown }) => void,
	): void;
	addEventListener(type: "close", listener: () => void): void;
	addEventListener(type: "error", listener: () => void): void;
	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, listener);
	}
	send(data: string): void {
		this.sent.push(JSON.parse(data));
	}
	close(): void {
		this.readyState = 3;
	}
	open(): void {
		this.readyState = 1;
		(this.listeners.get("open") as (() => void) | undefined)?.();
		this.receive({ type: "ready" });
	}
	receive(message: object): void {
		(
			this.listeners.get("message") as
				| ((event: { data: unknown }) => void)
				| undefined
		)?.({ data: JSON.stringify(message) });
	}
}

const fingerprint = "1".repeat(64);
const token = (label: string) =>
	`${Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM", v: 2 })).toString("base64url")}..a.${Buffer.from(label).toString("base64url")}.c`;
const parent: SealedLiveQuery<Row> = {
	capability: token("parent"),
	queryFingerprint: fingerprint,
	expiresAt: Date.now() + 300_000,
};
const grant: SealedSubset<Row> = {
	capability: token("subset"),
	parentQueryFingerprint: fingerprint,
	expiresAt: Date.now() + 300_000,
};
const key = (id: number) => id.toString(16).padStart(64, "0");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Only the WebSocket peer is fake; SDK reconciliation and TanStack are real. */
async function fixture(mutate?: () => Promise<void>) {
	const socket = new Socket();
	const client = createRealtimeClient({
		url: "ws://live.test",
		webSocketFactory: () => socket,
	});
	const sealSubset = vi.fn<SealSubsetFn<Row>>(
		async (): Promise<NonEmptyArray<SealedSubset<Row>>> => [grant],
	);
	const source = createCollection(
		realtimeCollectionOptions({
			id: "on-demand-items",
			client,
			query: parent,
			syncMode: "on-demand",
			sealSubset,
			getKey: (row) => row.id,
			onUpdate: mutate ? async () => mutate() : undefined,
		}),
	);
	cleanups.push(async () => {
		await source.cleanup();
		client.close();
	});
	source.startSyncImmediate();
	socket.open();
	const subscribe = socket.sent.find(
		(message) => message.type === "subscribe",
	);
	expect(subscribe).toMatchObject({ mode: "on-demand" });
	socket.receive({
		type: "subscribed",
		request_id: subscribe?.request_id,
		live_id: "9",
		epoch: "1",
		first_sequence: "1",
		columns: [
			{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
			{ name: "title", type_oid: 25, typmod: -1, codec: "pg_text" },
		],
	});
	await vi.waitFor(() => expect(source.status).toBe("ready"));
	let epoch = 1;
	let sequence = 1;
	const reads = () =>
		socket.sent.filter((message) => message.type === "read_subset");
	const selection = (id: number) => {
		const selected = createLiveQueryCollection({
			query: (q) =>
				q
					.from({ row: source })
					.where(({ row }) => eq(row.id, id))
					.select(({ row }) => ({ id: row.id, title: row.title })),
		});
		cleanups.push(() => selected.cleanup());
		return selected;
	};
	const complete = (rows: Row[], command = reads().at(-1)) => {
		if (!command) throw new Error("missing subset request");
		const target = {
			live_id: command.live_id,
			epoch: command.epoch,
			subset_id: command.subset_id,
		};
		socket.receive({
			type: "subset_start",
			...target,
			first_sequence: String(sequence),
			mvcc: { xmin: "1", xmax: "10", xip: [] },
		});
		if (rows.length)
			socket.receive({
				type: "subset_batch",
				...target,
				index: 0,
				rows: rows.map((row) => ({
					row_key: key(row.id),
					values: [String(row.id), row.title],
				})),
			});
		socket.receive({
			type: "subset_end",
			...target,
			batch_count: rows.length ? 1 : 0,
		});
	};
	const publish = (changes: readonly object[], txids: string[]) => {
		const publication = `p-${epoch}-${sequence}`;
		socket.receive({ type: "open", publication_id: publication });
		socket.receive({
			type: "keyed_results",
			publication_id: publication,
			index: 0,
			txids,
			targets: [
				{
					live_id: "9",
					epoch: String(epoch),
					sequence: String(sequence++),
				},
			],
			changes,
		});
		socket.receive({
			type: "commit",
			publication_id: publication,
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
	};
	const write = (rows: Row[], txids = ["7"]) =>
		publish(
			rows.map((row) => ({
				op: "upsert",
				row_key: key(row.id),
				values: [String(row.id), row.title],
			})),
			txids,
		);
	const remove = (ids: number[], txids = ["7"]) =>
		publish(
			ids.map((id) => ({ op: "remove", row_key: key(id) })),
			txids,
		);
	const reset = () => {
		epoch++;
		sequence = 1;
		socket.receive({ type: "open", publication_id: "reset" });
		socket.receive({
			type: "reset_required",
			publication_id: "reset",
			index: 0,
			targets: [
				{ live_id: "9", epoch: String(epoch), first_sequence: "1" },
			],
		});
		socket.receive({
			type: "commit",
			publication_id: "reset",
			body_count: 1,
			frontier: { lsn: "0/10" },
		});
	};
	return {
		source,
		socket,
		sealSubset,
		reads,
		selection,
		complete,
		write,
		remove,
		reset,
	};
}

describe("Realtime on-demand TanStack collections", () => {
	it("preserves a subscription setup failure without a missing-load-handler configuration error", () => {
		const client = createRealtimeClient({
			url: "ws://live.test",
			webSocketFactory: () => new Socket(),
		});
		client.close();
		const source = createCollection(
			realtimeCollectionOptions({
				client,
				query: parent,
				syncMode: "on-demand",
				sealSubset: async () => [grant],
				getKey: (row) => row.id,
			}),
		);
		cleanups.push(() => source.cleanup());
		expect(() => source.startSyncImmediate()).not.toThrow();
		expect(source.status).toBe("error");
	});
	it("discards initial live payloads, loads real query demand, and retains subsequent authorized upserts", async () => {
		const wire = await fixture();
		expect(wire.sealSubset).not.toHaveBeenCalled();
		wire.write([{ id: 1, title: "discarded before first load" }]);
		await wire.source.utils.awaitTxId("7");
		expect(wire.source.size).toBe(0);
		const selected = wire.selection(1);
		const loaded = selected.preload();
		await vi.waitFor(() => expect(wire.reads()).toHaveLength(1));
		wire.complete([{ id: 1, title: "loaded" }]);
		await loaded;
		expect(selected.toArray).toEqual([
			expect.objectContaining({ id: 1, title: "loaded" }),
		]);
		wire.write(
			[
				{ id: 1, title: "updated" },
				{ id: 2, title: "new outside demand" },
			],
			["8"],
		);
		await vi.waitFor(() =>
			expect(wire.source.get(2)?.title).toBe("new outside demand"),
		);
		expect(selected.toArray[0]?.title).toBe("updated");
		await selected.cleanup();
		wire.write([{ id: 3, title: "retained after demand release" }], ["9"]);
		expect(wire.source.get(3)?.title).toBe("retained after demand release");
	});

	it("keeps syncing after the parent removes a row outside cached demand", async () => {
		const wire = await fixture();
		const selected = wire.selection(1);
		const loaded = selected.preload();
		await vi.waitFor(() => expect(wire.reads()).toHaveLength(1));
		wire.complete([{ id: 1, title: "loaded" }]);
		await loaded;

		wire.remove([2], ["8"]);
		await wire.source.utils.awaitTxId("8");
		expect(wire.source.health.error).toBeNull();
		expect(wire.source.status).toBe("ready");
		expect(wire.source.toArray).toEqual([
			expect.objectContaining({ id: 1, title: "loaded" }),
		]);

		wire.write(
			[
				{ id: 1, title: "updated after unseen removal" },
				{ id: 3, title: "retained outside demand" },
			],
			["9"],
		);
		await wire.source.utils.awaitTxId("9");
		expect(selected.toArray[0]?.title).toBe("updated after unseen removal");
		expect(wire.source.get(3)?.title).toBe("retained outside demand");

		wire.remove([1, 3], ["10"]);
		await wire.source.utils.awaitTxId("10");
		expect(wire.source.size).toBe(0);
		expect(selected.toArray).toEqual([]);
		expect(wire.source.health.error).toBeNull();
		expect(
			wire.socket.sent.some((message) => message.type === "unsubscribe"),
		).toBe(false);
	});

	it("clears synced rows on reset and lets TanStack re-establish active demand", async () => {
		const wire = await fixture();
		const selected = wire.selection(1);
		const loaded = selected.preload();
		await vi.waitFor(() => expect(wire.reads()).toHaveLength(1));
		wire.complete([{ id: 1, title: "old" }]);
		await loaded;
		wire.reset();
		await vi.waitFor(() => expect(wire.reads()).toHaveLength(2));
		expect(wire.reads().at(-1)).toMatchObject({ epoch: "2" });
		expect(wire.source.get(1)).toBeUndefined();
		wire.complete([{ id: 1, title: "reacquired" }]);
		await vi.waitFor(() =>
			expect(selected.toArray[0]?.title).toBe("reacquired"),
		);
		expect(wire.sealSubset).toHaveBeenCalledTimes(2);
	});

	it("waits for queryable subset commits while optimistic write confirmation keeps flowing", async () => {
		let confirm!: () => Promise<boolean>;
		const wire = await fixture(async () => {
			await confirm();
		});
		confirm = () => wire.source.utils.awaitTxId("44");
		const first = wire.selection(1);
		const initial = first.preload();
		await vi.waitFor(() => expect(wire.reads()).toHaveLength(1));
		wire.complete([{ id: 1, title: "before" }]);
		await initial;
		const mutation = wire.source.update(1, (draft) => {
			draft.title = "optimistic";
		});
		const second = wire.selection(2);
		let complete = false;
		const loaded = second.preload().then(() => {
			complete = true;
		});
		await vi.waitFor(() => expect(wire.reads()).toHaveLength(2));
		wire.complete([{ id: 2, title: "subset" }]);
		await Promise.resolve();
		expect(complete).toBe(false);
		wire.write([{ id: 1, title: "authoritative" }], ["44"]);
		await mutation.when("settled");
		await loaded;
		expect(wire.source.get(1)?.title).toBe("authoritative");
		expect(second.toArray[0]?.title).toBe("subset");
	});
});
