import { afterEach, describe, expect, it, vi } from "vitest";
import { createPaginationOrdering } from "./pagination/ordering.js";

import { defineParsers } from "./postgres/parsers.js";
import { createRealtimeClient } from "./realtime-client.js";
import type { SealedLiveQuery } from "./sealed-query.js";
import type { SealedSubset } from "./sealed-subset.js";
import type {
	OnDemandLiveQueryOptions,
	OnDemandLiveQueryUpdate,
	RealtimeClient,
	WebSocketLike,
} from "./types.js";

type Listener = (() => void) | ((event: { readonly data: unknown }) => void);
class Socket implements WebSocketLike {
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	private readonly listeners = new Map<string, Set<Listener>>();
	onSend?: (message: Record<string, unknown>) => void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(
		type: "message",
		listener: (event: { readonly data: unknown }) => void,
	): void;
	addEventListener(type: "close", listener: () => void): void;
	addEventListener(type: "error", listener: () => void): void;
	addEventListener(type: string, listener: Listener): void {
		const entries = this.listeners.get(type) ?? new Set<Listener>();
		entries.add(listener);
		this.listeners.set(type, entries);
	}
	send(data: string): void {
		const message = JSON.parse(data);
		this.sent.push(message);
		this.onSend?.(message);
	}
	close(): void {
		this.readyState = 3;
		this.emit("close");
	}
	open(): void {
		this.readyState = 1;
		this.emit("open");
		this.receive({ type: "ready" });
	}
	receive(value: object): void {
		this.emit("message", JSON.stringify(value));
	}
	private emit(type: string, data?: unknown): void {
		for (const listener of this.listeners.get(type) ?? [])
			(listener as (event: { readonly data: unknown }) => void)({ data });
	}
}

interface Row {
	id: number;
	title: string;
}
const fingerprint = "1".repeat(64);
const a = "a".repeat(64);
const b = "b".repeat(64);
const clients: RealtimeClient[] = [];
const token = (label: string) =>
	`${Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM", v: 2 })).toString("base64url")}..a.${Buffer.from(label).toString("base64url")}.c`;
const query = (): SealedLiveQuery<Row> => ({
	capability: token("parent"),
	queryFingerprint: fingerprint,
	expiresAt: Date.now() + 60_000,
});
const subset = (label = "subset"): SealedSubset<Row> => ({
	capability: token(label),
	parentQueryFingerprint: fingerprint,
	expiresAt: Date.now() + 60_000,
});
const columns = [
	{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" },
	{ name: "title", type_oid: 25, typmod: -1, codec: "pg_text" },
];

function clientSetup() {
	const sockets: Socket[] = [];
	const client = createRealtimeClient({
		url: "ws://live.test",
		webSocketFactory: (_url, protocol) => {
			expect(protocol).toBe("neon.realtime.v4");
			const socket = new Socket();
			sockets.push(socket);
			return socket;
		},
	});
	clients.push(client);
	return { client, sockets };
}
function setup(options: Partial<OnDemandLiveQueryOptions<Row>> = {}) {
	const { client, sockets } = clientSetup();
	const subscription = client.subscribe(query(), {
		...options,
		mode: "on-demand",
	});
	const socket = sockets[0];
	if (!socket) throw new Error("missing socket");
	return { client, subscription, socket, sockets };
}
function admit(socket: Socket, liveId = "9", resultColumns = columns) {
	socket.open();
	const command = socket.sent
		.filter((message) => message.type === "subscribe")
		.at(-1);
	if (!command) throw new Error("missing subscribe");
	socket.receive({
		type: "subscribed",
		request_id: command.request_id,
		live_id: liveId,
		epoch: "1",
		first_sequence: "1",
		columns: resultColumns,
	});
}
function readCommand(socket: Socket, index = -1) {
	const command = socket.sent
		.filter((message) => message.type === "read_subset")
		.at(index);
	if (!command) throw new Error("missing read_subset");
	return command;
}
function start(
	socket: Socket,
	command = readCommand(socket),
	firstSequence = "1",
) {
	socket.receive({
		type: "subset_start",
		live_id: command.live_id,
		epoch: command.epoch,
		subset_id: command.subset_id,
		first_sequence: firstSequence,
		mvcc: { xmin: "1", xmax: "10", xip: [] },
	});
}
function rows(
	socket: Socket,
	values: { row_key: string; values: string[] }[],
	command = readCommand(socket),
) {
	socket.receive({
		type: "subset_batch",
		live_id: command.live_id,
		epoch: command.epoch,
		subset_id: command.subset_id,
		index: 0,
		rows: values,
	});
}
function end(socket: Socket, count = 1, command = readCommand(socket)) {
	socket.receive({
		type: "subset_end",
		live_id: command.live_id,
		epoch: command.epoch,
		subset_id: command.subset_id,
		batch_count: count,
	});
}
function write(
	socket: Socket,
	changes: object[],
	sequence = "1",
	epoch = "1",
	txids = ["7"],
) {
	const id = `p-${epoch}-${sequence}`;
	socket.receive({ type: "open", publication_id: id });
	socket.receive({
		type: "keyed_results",
		publication_id: id,
		index: 0,
		txids,
		targets: [{ live_id: "9", epoch, sequence }],
		changes,
	});
	socket.receive({
		type: "commit",
		publication_id: id,
		body_count: 1,
		frontier: { lsn: "0/10" },
	});
}
function reset(socket: Socket, epoch = "2") {
	socket.receive({ type: "open", publication_id: "reset" });
	socket.receive({
		type: "reset_required",
		publication_id: "reset",
		index: 0,
		targets: [{ live_id: "9", epoch, first_sequence: "1" }],
	});
	socket.receive({
		type: "commit",
		publication_id: "reset",
		body_count: 1,
		frontier: { lsn: "0/10" },
	});
}

afterEach(() => {
	for (const client of clients.splice(0)) client.close();
	vi.useRealTimers();
});

describe("raw on-demand client", () => {
	it("queues reads behind initial sealing and cancels an individual read without cancelling the subscription", async () => {
		vi.useFakeTimers();
		const socket = new Socket();
		const client = createRealtimeClient({
			url: "ws://live.test",
			webSocketFactory: () => socket,
		});
		clients.push(client);
		let resolve!: (query: SealedLiveQuery<Row>) => void;
		const subscription = client.subscribe({
			mode: "on-demand",
			sealer: {
				seal: () =>
					new Promise<SealedLiveQuery<Row>>((done) => {
						resolve = done;
					}),
			},
		});
		const abort = new AbortController();
		const cancelled = expect(
			subscription.readSubset(subset("cancelled"), {
				signal: abort.signal,
			}),
		).rejects.toThrow("cancel just this read");
		const result = subscription.readSubset(subset());
		await vi.advanceTimersByTimeAsync(0);
		abort.abort(new Error("cancel just this read"));
		await cancelled;
		expect(subscription.getState().status).toBe("connecting");
		expect(socket.sent).toEqual([]);
		resolve(query());
		await vi.advanceTimersByTimeAsync(0);
		admit(socket);
		await vi.advanceTimersByTimeAsync(0);
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toHaveLength(1);
		start(socket);
		rows(socket, [{ row_key: a, values: ["1", "loaded"] }]);
		end(socket);
		await expect(result).resolves.toMatchObject({
			snapshot: { rowCount: 1, lastRow: { id: 1, title: "loaded" } },
		});
	});

	it.each([
		"unsubscribe",
		"close",
		"failure",
	])("settles subset reads waiting for initial sealing on %s", async (action) => {
		vi.useFakeTimers();
		let reject!: (cause: unknown) => void;
		const createSocket = vi.fn(() => new Socket());
		const client = createRealtimeClient({
			url: "ws://live.test",
			webSocketFactory: createSocket,
		});
		clients.push(client);
		const subscription = client.subscribe({
			mode: "on-demand",
			sealer: {
				seal: () =>
					new Promise<SealedLiveQuery<Row>>((_resolve, no) => {
						reject = no;
					}),
			},
		});
		const result = expect(
			subscription.readSubset(subset()),
		).rejects.toThrow(action === "failure" ? "seal denied" : /closed/);
		await vi.advanceTimersByTimeAsync(0);
		if (action === "unsubscribe") subscription.unsubscribe();
		else if (action === "close") client.close();
		else reject(new Error("seal denied"));
		await result;
		expect(createSocket).not.toHaveBeenCalled();
	});

	it("is ready after admission and receives unloaded changes without rows", async () => {
		const { subscription, socket } = setup();
		const updates: OnDemandLiveQueryUpdate<Row>[] = [];
		subscription.onUpdate((update) => updates.push(update));
		admit(socket);
		expect(
			socket.sent.find((message) => message.type === "subscribe"),
		).toMatchObject({ mode: "on-demand" });
		expect(subscription.getState().status).toBe("live");
		write(socket, [
			{ op: "upsert", row_key: a, values: ["1", "live"] },
			{ op: "remove", row_key: b },
		]);
		expect(updates).toEqual([
			{
				type: "changes",
				changes: [
					{ type: "upsert", rowId: a, row: { id: 1, title: "live" } },
					{ type: "remove", rowId: b },
				],
				batch: { source: "stream", txids: ["7"] },
			},
		]);
		await subscription.awaitTxId("7", 100);
	});

	it("queues before admission and captures original count and final values before replay", async () => {
		const { subscription, socket } = setup();
		const updates: OnDemandLiveQueryUpdate<Row>[] = [];
		subscription.onUpdate((update) => updates.push(update));
		const loaded = subscription.readSubset(subset());
		expect(socket.sent).toEqual([]);
		admit(socket);
		start(socket);
		rows(socket, [
			{ row_key: b, values: ["2", "first"] },
			{ row_key: a, values: ["1", "original last"] },
		]);
		write(socket, [
			{ op: "upsert", row_key: a, values: ["1", "new last"] },
			{ op: "remove", row_key: b },
		]);
		expect(updates).toEqual([]);
		end(socket);
		await expect(loaded).resolves.toEqual({
			subsetId: readCommand(socket).subset_id,
			snapshot: {
				rowCount: 2,
				lastRow: { id: 1, title: "original last" },
			},
		});
		expect(updates).toHaveLength(1);
		expect(updates[0]).toMatchObject({
			type: "changes",
			batch: { source: "subset", txids: ["7"] },
		});
	});

	it("delivers an empty subset before resolving and keeps async listener work independent", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		let delivered = false;
		subscription.onUpdate(async () => {
			delivered = true;
			await new Promise(() => {});
		});
		const loaded = subscription.readSubset(subset());
		start(socket);
		end(socket, 0);
		expect(delivered).toBe(true);
		await expect(loaded).resolves.toMatchObject({
			snapshot: { rowCount: 0, lastRow: null },
		});
	});

	it("serializes independent reads and cancels a queued request without sending it", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		const controller = new AbortController();
		const first = subscription.readSubset(subset("first"));
		const skipped = subscription
			.readSubset(subset("skipped"), { signal: controller.signal })
			.catch((error) => error);
		const last = subscription.readSubset(subset("last"));
		controller.abort("skip");
		expect(await skipped).toBe("skip");
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toHaveLength(1);
		start(socket);
		end(socket, 0);
		await first;
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toHaveLength(2);
		start(socket);
		end(socket, 0);
		await last;
	});

	it("allocates increasing wire IDs across independent subscription queues", async () => {
		const { client, subscription: firstParent, socket } = setup();
		admit(socket);
		const secondParent = client.subscribe(query(), { mode: "on-demand" });
		const subscribe = socket.sent
			.filter((message) => message.type === "subscribe")
			.at(-1);
		if (!subscribe) throw new Error("missing second subscribe");
		socket.receive({
			type: "subscribed",
			request_id: subscribe.request_id,
			live_id: "10",
			epoch: "1",
			first_sequence: "1",
			columns,
		});

		const first = firstParent.readSubset(subset("first"));
		const queued = firstParent.readSubset(subset("queued"));
		const other = secondParent.readSubset(subset("other"));
		const firstCommand = readCommand(socket, 0);
		const otherCommand = readCommand(socket, 1);
		start(socket, firstCommand);
		end(socket, 0, firstCommand);
		await first;
		const queuedCommand = readCommand(socket, 2);
		start(socket, otherCommand);
		end(socket, 0, otherCommand);
		start(socket, queuedCommand);
		end(socket, 0, queuedCommand);
		await Promise.all([other, queued]);
		const commands = [firstCommand, otherCommand, queuedCommand];
		expect(commands.map((command) => command.live_id)).toEqual([
			"9",
			"10",
			"9",
		]);
		expect(BigInt(String(otherCommand.subset_id))).toBeGreaterThan(
			BigInt(String(firstCommand.subset_id)),
		);
		expect(BigInt(String(queuedCommand.subset_id))).toBeGreaterThan(
			BigInt(String(otherCommand.subset_id)),
		);
	});

	it("rejects dispatched reads before subset_start when a parent parser fails on a shared socket", async () => {
		vi.useFakeTimers();
		const socket = new Socket();
		const original = new Error("application parser failed");
		const client = createRealtimeClient({
			url: "ws://live.test",
			webSocketFactory: () => socket,
			parsers: defineParsers({
				25: (value) => {
					if (value === "bad") throw original;
					return value;
				},
			}),
		});
		clients.push(client);
		const failed = client.subscribe(query(), { mode: "on-demand" });
		admit(socket);
		const surviving = client.subscribe(query(), { mode: "on-demand" });
		const subscribe = socket.sent
			.filter((message) => message.type === "subscribe")
			.at(-1);
		if (!subscribe) throw new Error("missing second subscribe");
		socket.receive({
			type: "subscribed",
			request_id: subscribe.request_id,
			live_id: "10",
			epoch: "1",
			first_sequence: "1",
			columns,
		});
		const dispatchedFailure = vi.fn();
		const queuedFailure = vi.fn();
		const dispatched = failed.readSubset(subset()).catch(dispatchedFailure);
		const queued = failed.readSubset(subset("queued")).catch(queuedFailure);
		const command = readCommand(socket);
		write(socket, [{ op: "upsert", row_key: a, values: ["1", "bad"] }]);
		await vi.advanceTimersByTimeAsync(0);

		expect(failed.getState()).toMatchObject({
			status: "error",
			error: { code: "parser_error", cause: original },
		});
		expect(dispatchedFailure).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ code: "invalidated" }),
		);
		expect(queuedFailure).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ code: "invalidated" }),
		);
		await Promise.all([dispatched, queued]);
		expect(socket.readyState).toBe(1);
		expect(surviving.getState().status).toBe("live");

		// No unsubscribe acknowledgement is needed to settle the failed parent's reads.
		start(socket, command);
		end(socket, 0, command);
		expect(dispatchedFailure).toHaveBeenCalledOnce();
		const other = surviving.readSubset(subset("surviving"));
		start(socket);
		rows(socket, [{ row_key: b, values: ["2", "still live"] }]);
		end(socket);
		await expect(other).resolves.toMatchObject({
			snapshot: { rowCount: 1, lastRow: { id: 2, title: "still live" } },
		});
		expect(socket.readyState).toBe(1);
		expect(surviving.getState().status).toBe("live");
	});

	it("locally aborts a started read without sending a backend command", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		const updates: OnDemandLiveQueryUpdate<Row>[] = [];
		subscription.onUpdate((update) => updates.push(update));
		const controller = new AbortController();
		const loaded = subscription
			.readSubset(subset(), { signal: controller.signal })
			.catch((error) => error);
		start(socket);
		rows(socket, [{ row_key: a, values: ["1", "discard"] }]);
		write(socket, [{ op: "upsert", row_key: b, values: ["2", "keep"] }]);
		controller.abort("cancel read");
		expect(await loaded).toBe("cancel read");
		expect(updates).toEqual([
			{
				type: "changes",
				changes: [
					{ type: "upsert", rowId: b, row: { id: 2, title: "keep" } },
				],
				batch: { source: "stream", txids: ["7"] },
			},
		]);
		expect(socket.sent.at(-1)).toMatchObject({ type: "read_subset" });
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toHaveLength(1);
		end(socket);
		expect(subscription.getState().status).toBe("live");
	});

	it.each([
		"error",
		"abort",
	] as const)("finishes buffered delivery before a listener renews during subset %s", async (terminal) => {
		vi.useFakeTimers();
		const { subscription, socket } = setup();
		admit(socket);
		socket.onSend = (message) => {
			if (message.type === "ping")
				socket.receive({ type: "pong", token: message.token });
		};
		const controller = new AbortController();
		const loaded = subscription
			.readSubset(subset(), { signal: controller.signal })
			.catch((error) => error);
		start(socket);
		write(
			socket,
			[{ op: "upsert", row_key: a, values: ["1", "first"] }],
			"1",
			"1",
			["11"],
		);
		write(
			socket,
			[{ op: "upsert", row_key: b, values: ["2", "second"] }],
			"2",
			"1",
			["12"],
		);
		await vi.advanceTimersByTimeAsync(56_000);
		const delivered: string[] = [];
		const renewal = vi.fn(() =>
			subscription.renew(query()).catch((error) => error),
		);
		subscription.onUpdate((update) => {
			if (update.type !== "changes") return;
			for (const change of update.changes)
				if (change.type === "upsert") delivered.push(change.row.title);
			if (renewal.mock.calls.length === 0) void renewal();
		});
		if (terminal === "error") {
			const command = readCommand(socket);
			socket.receive({
				type: "subset_error",
				live_id: command.live_id,
				epoch: command.epoch,
				subset_id: command.subset_id,
				code: "subset_failed",
				message: "Read failed",
			});
		} else controller.abort("stop read");
		expect(delivered).toEqual(["first", "second"]);
		expect(socket.readyState).toBe(1);
		await loaded;
		await vi.advanceTimersByTimeAsync(0);
		const replacement = socket.sent
			.filter((message) => message.type === "subscribe")
			.at(-1);
		if (!replacement) throw new Error("missing replacement subscription");
		expect(replacement.request_id).not.toBe("1");
		socket.receive({
			type: "subscribed",
			request_id: replacement.request_id,
			live_id: "10",
			epoch: "1",
			first_sequence: "1",
			columns,
		});
		await expect(renewal.mock.results[0]?.value).resolves.toBeUndefined();
		expect(subscription.getState().status).toBe("live");
		expect(socket.readyState).toBe(1);
	});

	it("rejects old reads at reset and immediately allows reads in the new epoch", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		const updates: OnDemandLiveQueryUpdate<Row>[] = [];
		subscription.onUpdate((update) => updates.push(update));
		const old = subscription.readSubset(subset()).catch((error) => error);
		const queued = subscription
			.readSubset(subset("queued"))
			.catch((error) => error);
		const oldCommand = readCommand(socket);
		start(socket);
		reset(socket);
		expect(await old).toMatchObject({
			code: "invalidated",
			retryable: true,
		});
		expect(await queued).toMatchObject({
			code: "invalidated",
			retryable: true,
		});
		expect(updates).toEqual([{ type: "reset" }]);
		end(socket, 0, oldCommand);
		const next = subscription.readSubset(subset());
		expect(readCommand(socket).epoch).toBe("2");
		start(socket);
		end(socket, 0);
		await next;
	});

	it("does not cancel a completed read when its listener closes the client", async () => {
		const { client, subscription, socket } = setup();
		admit(socket);
		subscription.onUpdate(() => client.close());
		const loaded = subscription.readSubset(subset());
		start(socket);
		rows(socket, [{ row_key: a, values: ["1", "delivered"] }]);
		end(socket);
		await expect(loaded).resolves.toMatchObject({
			snapshot: { rowCount: 1, lastRow: { id: 1, title: "delivered" } },
		});
	});

	it("rejects one failed read and dispatches the next without failing its parent", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		const first = subscription.readSubset(subset()).catch((error) => error);
		const next = subscription.readSubset(subset("next"));
		const command = readCommand(socket);
		socket.receive({
			type: "subset_error",
			live_id: command.live_id,
			epoch: command.epoch,
			subset_id: command.subset_id,
			code: "subset_failed",
			message: "Read failed",
			sqlstate: "57014",
		});
		await expect(first).resolves.toMatchObject({
			code: "subset_failed",
			sqlState: "57014",
		});
		expect(readCommand(socket).subset_id).not.toBe(command.subset_id);
		start(socket);
		end(socket, 0);
		await next;
		expect(subscription.getState().status).toBe("live");
	});

	it("cancels before the stream cut and consumes late frames before advancing the queue", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		const controller = new AbortController();
		const cancelled = subscription
			.readSubset(subset(), { signal: controller.signal })
			.catch((error) => error);
		const next = subscription.readSubset(subset("next"));
		controller.abort("cancel before start");
		await expect(cancelled).resolves.toBe("cancel before start");
		expect(socket.sent.at(-1)).toMatchObject({ type: "read_subset" });
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toHaveLength(1);
		start(socket);
		rows(socket, [{ row_key: a, values: ["1", "discarded"] }]);
		end(socket);
		start(socket);
		end(socket, 0);
		await expect(next).resolves.toMatchObject({
			snapshot: { rowCount: 0, lastRow: null },
		});
	});

	it("checks queued grant expiry again before dispatch", async () => {
		vi.useFakeTimers();
		const { subscription, socket } = setup();
		admit(socket);
		const first = subscription.readSubset(subset());
		const expired = subscription
			.readSubset({ ...subset(), expiresAt: Date.now() + 1 })
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(2);
		start(socket);
		end(socket, 0);
		await first;
		await expect(expired).resolves.toMatchObject({
			code: "authorization_expired",
		});
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toHaveLength(1);
	});

	it.each([
		"unsubscribe",
		"close",
		"disconnect",
	] as const)("settles dispatched and queued reads on %s", async (action) => {
		const { client, subscription, socket } = setup();
		admit(socket);
		const first = subscription.readSubset(subset()).catch((error) => error);
		const queued = subscription
			.readSubset(subset())
			.catch((error) => error);
		start(socket);
		if (action === "unsubscribe") subscription.unsubscribe();
		else if (action === "close") client.close();
		else socket.close();
		expect(await first).toBeInstanceOf(Error);
		expect(await queued).toBeInstanceOf(Error);
	});

	it("ignores a late subset error after parent termination and keeps a sibling usable", async () => {
		const { client, subscription, socket } = setup();
		admit(socket);
		const sibling = client.subscribe(query(), { mode: "on-demand" });
		const command = socket.sent
			.filter((message) => message.type === "subscribe")
			.at(-1);
		socket.receive({
			type: "subscribed",
			request_id: command?.request_id,
			live_id: "10",
			epoch: "1",
			first_sequence: "1",
			columns,
		});
		const pending = subscription
			.readSubset(subset())
			.catch((error) => error);
		const read = readCommand(socket);
		socket.receive({
			type: "subscription_error",
			live_id: "9",
			code: "authorization_expired",
			message: "authorization expired",
		});
		expect(await pending).toBeInstanceOf(Error);
		socket.receive({
			type: "subset_error",
			live_id: "9",
			epoch: "1",
			subset_id: read.subset_id,
			code: "invalidated",
			message: "subset parent unavailable or invalidated",
		});
		expect(socket.readyState).toBe(1);
		expect(sibling.getState().status).toBe("live");
		const next = sibling.readSubset(subset());
		start(socket);
		end(socket, 0);
		await expect(next).resolves.toMatchObject({
			snapshot: { rowCount: 0 },
		});
	});

	it("keeps renewal on the shared owner and reuses the latest parent after reconnect", async () => {
		vi.useFakeTimers();
		const replacement = { ...query(), capability: token("replacement") };
		const seal = vi.fn(async () => replacement);
		const { subscription, socket, sockets } = setup({ sealer: { seal } });
		const updates: OnDemandLiveQueryUpdate<Row>[] = [];
		subscription.onUpdate((update) => updates.push(update));
		admit(socket);
		socket.onSend = (message) => {
			if (message.type === "ping")
				socket.receive({ type: "pong", token: message.token });
		};
		// The setup helper's broad option type deliberately doesn't promise
		// autoRenew at compile time; the runtime facade still delegates it.
		const stop = Reflect.get(subscription, "autoRenew")();
		await vi.advanceTimersByTimeAsync(40_000);
		expect(seal).toHaveBeenCalledOnce();
		expect(
			socket.sent.filter((message) => message.type === "renew").at(-1),
		).toMatchObject({
			type: "renew",
			authorization: replacement.capability,
		});
		socket.receive({ type: "renewed", live_id: "9" });
		await vi.advanceTimersByTimeAsync(0);
		expect(updates).toEqual([]);
		stop();
		socket.close();
		expect(updates).toEqual([{ type: "reset" }]);
		await vi.advanceTimersByTimeAsync(1_000);
		const next = sockets[1];
		if (!next) throw new Error("missing reconnect");
		admit(next);
		expect(
			next.sent.find((message) => message.type === "subscribe"),
		).toMatchObject({
			mode: "on-demand",
			authorization: replacement.capability,
		});
		const loaded = subscription.readSubset(subset());
		start(next);
		end(next, 0);
		await loaded;
		expect(subscription.getState().status).toBe("live");
	});

	it("reports the subset capability size limit without failing the parent", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		await expect(
			subscription.readSubset(subset("x".repeat(262_144))),
		).rejects.toThrow(
			"Invalid sealed subset: capability exceeds the 262144-byte UTF-8 limit",
		);
		expect(
			socket.sent.some((message) => message.type === "read_subset"),
		).toBe(false);
		expect(subscription.getState().status).toBe("live");
		const loaded = subscription.readSubset(subset());
		start(socket);
		end(socket, 0);
		await expect(loaded).resolves.toMatchObject({
			snapshot: { rowCount: 0, lastRow: null },
		});
	});

	it("retains the validation cause for malformed subset capabilities", async () => {
		const { subscription, socket } = setup();
		admit(socket);
		await expect(
			subscription.readSubset({ ...subset(), capability: "not-a-token" }),
		).rejects.toMatchObject({
			message:
				"Invalid sealed subset: capability has an unsupported format",
			cause: { message: "Invalid sealed live query" },
		});
		expect(
			socket.sent.some((message) => message.type === "read_subset"),
		).toBe(false);
		expect(subscription.getState().status).toBe("live");
	});

	it.each([
		{
			field: "expiresAt",
			value: -1,
			reason: "expiresAt must be a positive safe integer",
		},
		{
			field: "parentQueryFingerprint",
			value: "private-invalid-value",
			reason: "parentQueryFingerprint must be 64 lowercase hexadecimal characters",
		},
	])("explains invalid $field without echoing its value", async ({
		field,
		value,
		reason,
	}) => {
		const { subscription, socket } = setup();
		admit(socket);
		await expect(
			subscription.readSubset({ ...subset(), [field]: value }),
		).rejects.toMatchObject({
			message: `Invalid sealed subset: ${reason}`,
			cause: { message: "Invalid sealed live query" },
		});
		expect(
			socket.sent.some((message) => message.type === "read_subset"),
		).toBe(false);
	});

	it("refuses unsupported materialization and wrong-parent grants before sending", async () => {
		const { client, subscription, socket } = setup();
		// Exercise JavaScript callers as well as the compile-time exclusions.
		expect(() =>
			Reflect.apply(client.subscribe, client, [
				query(),
				{ mode: "on-demand", materialize: true },
			]),
		).toThrow(/materialization/);
		expect(() =>
			Reflect.apply(client.subscribe, client, [
				query(),
				{ mode: "on-demand", initialData: [] },
			]),
		).toThrow(/initialData/);
		admit(socket);
		await expect(
			subscription.readSubset({
				...subset(),
				parentQueryFingerprint: "2".repeat(64),
			}),
		).rejects.toThrow(/different parent/);
		await expect(
			subscription.readSubset({ ...subset(), expiresAt: Date.now() - 1 }),
		).rejects.toMatchObject({ code: "authorization_expired" });
		expect(
			socket.sent.filter((message) => message.type === "read_subset"),
		).toEqual([]);
	});
});

describe("paginated client integration", () => {
	it("seals its parent through the base subscription and queues the first page", async () => {
		vi.useFakeTimers();
		const { client, sockets } = clientSetup();
		let resolve!: (query: SealedLiveQuery<Row>) => void;
		const seal = vi.fn(
			() =>
				new Promise<SealedLiveQuery<Row>>((done) => {
					resolve = done;
				}),
		);
		const sealSubset = vi.fn(async () => [subset()] as const);
		const paginated = client.subscribePaginated({
			pageSize: 2,
			ordering: {
				compare: (a, b) => a.id - b.id,
				createDemand: ({ after, limit }) => ({ after, limit }),
			},
			sealer: { seal, sealSubset },
		});
		paginated.autoRenew();
		expect(paginated.getSnapshot()).toMatchObject({
			status: "connecting",
			data: [],
			isLoadingNextPage: false,
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(seal).toHaveBeenCalledOnce();
		expect(sealSubset).not.toHaveBeenCalled();
		const loaded = paginated.loadNextPage();
		expect(paginated.loadNextPage()).toBe(loaded);
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets).toHaveLength(0);
		resolve(query());
		await vi.advanceTimersByTimeAsync(0);
		const socket = sockets[0];
		if (!socket) throw new Error("missing socket");
		admit(socket);
		await vi.advanceTimersByTimeAsync(0);
		start(socket);
		rows(socket, [{ row_key: a, values: ["1", "loaded"] }]);
		end(socket);
		await loaded;
		expect(paginated.getSnapshot()).toMatchObject({
			status: "live",
			data: [{ id: 1, title: "loaded" }],
			hasNextPage: false,
		});
		expect(seal).toHaveBeenCalledOnce();
	});

	it.each([
		"failure",
		"unsubscribe",
		"close",
	])("settles pagination waiting for its first sealed parent on %s", async (action) => {
		vi.useFakeTimers();
		const { client, sockets } = clientSetup();
		let reject!: (cause: unknown) => void;
		let signal: AbortSignal | undefined;
		const paginated = client.subscribePaginated({
			pageSize: 2,
			ordering: {
				compare: (a, b) => a.id - b.id,
				createDemand: ({ after }) => after,
			},
			sealer: {
				seal: (options) => {
					signal = options?.signal;
					return new Promise<SealedLiveQuery<Row>>((_yes, no) => {
						reject = no;
					});
				},
				sealSubset: async () => [subset()],
			},
		});
		const loaded = expect(paginated.loadNextPage()).rejects.toBeDefined();
		await vi.advanceTimersByTimeAsync(0);
		if (action === "failure") reject(new Error("seal denied"));
		else if (action === "unsubscribe") paginated.unsubscribe();
		else client.close();
		await loaded;
		expect(paginated.getSnapshot().status).toBe(
			action === "failure" ? "error" : "closed",
		);
		if (action !== "failure") expect(signal?.aborted).toBe(true);
		expect(sockets).toHaveLength(0);
	});

	it("validates page size before creating a raw subscription", () => {
		const { client, sockets } = clientSetup();
		for (const pageSize of [
			0,
			-1,
			0.5,
			Infinity,
			NaN,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			expect(() =>
				client.subscribePaginated(query(), {
					pageSize,
					ordering: {
						compare: (a, b) => a.id - b.id,
						createDemand: ({ after }) => after,
					},
					sealer: { sealSubset: async () => [subset()] },
				}),
			).toThrow("positive safe integer");
		}
		expect(sockets).toEqual([]);
	});

	it("owns one on-demand subscription and captures the original boundary before replay", async () => {
		const { client, sockets } = clientSetup();
		const demands: (number | null)[] = [];
		const paginated = client.subscribePaginated(query(), {
			pageSize: 2,
			ordering: {
				compare: (a, b) => a.id - b.id,
				createDemand: ({ after }) => ({ afterId: after?.id ?? null }),
			},
			sealer: {
				seal: async () => query(),
				sealSubset: async ({ demand }) => {
					demands.push(demand.afterId);
					return [subset()];
				},
			},
		});
		const socket = sockets[0];
		if (!socket) throw new Error("missing socket");
		admit(socket);
		expect(
			socket.sent.find((message) => message.type === "subscribe"),
		).toMatchObject({ mode: "on-demand" });
		expect(paginated.getSnapshot().data).toEqual([]);
		const stop = paginated.autoRenew();
		stop();
		const first = paginated.loadNextPage();
		await vi.waitFor(() =>
			expect(
				socket.sent.some((message) => message.type === "read_subset"),
			).toBe(true),
		);
		start(socket);
		rows(socket, [
			{ row_key: a, values: ["1", "first"] },
			{ row_key: b, values: ["2", "boundary"] },
		]);
		write(socket, [{ op: "remove", row_key: b }]);
		end(socket);
		await first;
		expect(paginated.getSnapshot().data).toEqual([
			{ id: 1, title: "first" },
		]);
		expect(paginated.getSnapshot().hasNextPage).toBe(true);
		const next = paginated.loadNextPage();
		await vi.waitFor(() =>
			expect(
				socket.sent.filter((message) => message.type === "read_subset"),
			).toHaveLength(2),
		);
		expect(demands).toEqual([null, 2]);
		start(socket, readCommand(socket), "2");
		rows(socket, [{ row_key: "c".repeat(64), values: ["3", "last"] }]);
		end(socket);
		await next;
		expect(paginated.getSnapshot().data).toEqual([
			{ id: 1, title: "first" },
			{ id: 3, title: "last" },
		]);
		expect(paginated.getSnapshot().hasNextPage).toBe(false);
		write(
			socket,
			[
				{
					op: "upsert",
					row_key: "d".repeat(64),
					values: ["4", "new after end"],
				},
			],
			"2",
			"1",
			["11"],
		);
		await paginated.awaitTxId("11", 100);
		expect(paginated.getSnapshot().data.at(-1)).toEqual({
			id: 4,
			title: "new after end",
		});
		expect(
			socket.sent.filter((message) => message.type === "subscribe"),
		).toHaveLength(1);
		paginated.unsubscribe();
	});

	it("waits for page materialization when confirmation comes only from MVCC progress", async () => {
		const { client, sockets } = clientSetup();
		const paginated = client.subscribePaginated(query(), {
			pageSize: 2,
			ordering: {
				compare: (a, b) => a.id - b.id,
				createDemand: ({ after }) => after,
			},
			sealer: {
				sealSubset: async () => [
					subset("part one"),
					subset("part two"),
				],
			},
		});
		const socket = sockets[0];
		if (!socket) throw new Error("missing socket");
		admit(socket);
		const load = paginated.loadNextPage();
		await vi.waitFor(() =>
			expect(
				socket.sent.filter((message) => message.type === "read_subset"),
			).toHaveLength(1),
		);
		start(socket);
		rows(socket, [{ row_key: a, values: ["1", "one"] }]);
		socket.receive({
			type: "progress",
			mvcc: { xmin: "1", xmax: "10", xip: [] },
		});
		end(socket);
		await vi.waitFor(() =>
			expect(
				socket.sent.filter((message) => message.type === "read_subset"),
			).toHaveLength(2),
		);
		await expect(paginated.awaitTxId("5", 1)).rejects.toThrow("Timed out");
		let confirmedRows: readonly Row[] | undefined;
		const confirmed = paginated.awaitTxId("0005").then(() => {
			confirmedRows = paginated.getSnapshot().data;
		});
		await Promise.resolve();
		expect(confirmedRows).toBeUndefined();
		start(socket);
		rows(socket, [{ row_key: b, values: ["2", "two"] }]);
		end(socket);
		await load;
		await confirmed;
		expect(confirmedRows).toEqual([
			{ id: 1, title: "one" },
			{ id: 2, title: "two" },
		]);
		paginated.unsubscribe();
	});

	it("client closure cancels sealing even if the application's request ignores its signal", async () => {
		const { client, sockets } = clientSetup();
		const sealing = vi.fn(
			() => new Promise<readonly [SealedSubset<Row>]>(() => {}),
		);
		const paginated = client.subscribePaginated(query(), {
			pageSize: 50,
			ordering: {
				compare: (a, b) => a.id - b.id,
				createDemand: ({ after }) => after,
			},
			sealer: { sealSubset: sealing },
		});
		admit(sockets[0]);
		const loading = paginated.loadNextPage();
		const rejected = expect(loading).rejects.toThrow("closed");
		await vi.waitFor(() => expect(sealing).toHaveBeenCalledTimes(1));
		client.close();
		await rejected;
		expect(paginated.getSnapshot()).toMatchObject({
			status: "closed",
			isLoadingNextPage: false,
		});
	});
});

it("exposes immutable current-admission columns before loading any on-demand rows", async () => {
	vi.useFakeTimers();
	const { subscription, socket, sockets } = setup();
	expect(subscription.getColumns()).toBeUndefined();
	admit(socket);
	const metadata = subscription.getColumns();
	expect(metadata).toEqual(columns);
	expect(Object.isFrozen(metadata)).toBe(true);
	expect(Object.isFrozen(metadata?.[0])).toBe(true);
	expect(subscription.getState().status).toBe("live");
	expect(socket.sent.some((message) => message.type === "read_subset")).toBe(
		false,
	);
	socket.close();
	expect(subscription.getColumns()).toBeUndefined();
	await vi.advanceTimersByTimeAsync(1000);
	const next = sockets[1];
	if (!next) throw new Error("missing reconnect");
	admit(next);
	expect(subscription.getColumns()).toEqual(columns);
	expect(subscription.getColumns()).not.toBe(metadata);
	subscription.unsubscribe();
	expect(subscription.getColumns()).toBeUndefined();
});

describe("pagination admission metadata", () => {
	it("waits for metadata before first demand and automatically includes output types", async () => {
		const { client, sockets } = clientSetup();
		const sealSubset = vi.fn(async () => [subset()] as const);
		const page = client.subscribePaginated(query(), {
			pageSize: 2,
			ordering: createPaginationOrdering([
				{ column: "title" },
				{ column: "id" },
			]),
			sealer: { sealSubset },
		});
		const loading = page.loadNextPage();
		await Promise.resolve();
		await Promise.resolve();
		expect(sealSubset).not.toHaveBeenCalled();
		admit(sockets[0]);
		await vi.waitFor(() => expect(sealSubset).toHaveBeenCalledOnce());
		expect(sealSubset.mock.calls[0]).toMatchObject([
			{
				demand: {
					ordering: [
						{ column: "title", type: "text" },
						{ column: "id", type: "int4" },
					],
				},
			},
		]);
		start(sockets[0]);
		end(sockets[0], 0);
		await loading;
		expect(page.getColumns()).toEqual(columns);
	});
	it("rejects unsupported output types before sealing, even with no loaded rows", async () => {
		const { client, sockets } = clientSetup();
		const sealSubset = vi.fn(async () => [subset()] as const);
		const page = client.subscribePaginated(query(), {
			pageSize: 2,
			ordering: createPaginationOrdering([{ column: "id" }]),
			sealer: { sealSubset },
		});
		admit(sockets[0], "9", [{ ...columns[0], type_oid: 20 }, columns[1]]);
		await expect(page.loadNextPage()).rejects.toThrow(
			/Unsupported pagination ordering column/,
		);
		expect(sealSubset).not.toHaveBeenCalled();
	});
	it("cancels a first page waiting for admission without invoking application sealing", async () => {
		const { client } = clientSetup();
		const sealSubset = vi.fn(async () => [subset()] as const);
		const page = client.subscribePaginated(query(), {
			pageSize: 2,
			ordering: createPaginationOrdering([{ column: "id" }]),
			sealer: { sealSubset },
		});
		const loading = page.loadNextPage();
		const rejected = expect(loading).rejects.toThrow(/closed/);
		await Promise.resolve();
		page.unsubscribe();
		await rejected;
		expect(sealSubset).not.toHaveBeenCalled();
	});
	it("rebinds declarative comparisons after reconnect instead of retaining old output types", async () => {
		vi.useFakeTimers();
		const { client, sockets } = clientSetup();
		const sealSubset = vi.fn(async () => [subset()] as const);
		const page = client.subscribePaginated(query(), {
			pageSize: 2,
			ordering: createPaginationOrdering([{ column: "id" }]),
			sealer: { sealSubset },
		});
		admit(sockets[0]);
		const first = page.loadNextPage();
		await vi.advanceTimersByTimeAsync(0);
		start(sockets[0]);
		end(sockets[0], 0);
		await first;
		sockets[0].close();
		expect(page.getColumns()).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1000);
		admit(sockets[1], "10", [{ ...columns[0], type_oid: 20 }, columns[1]]);
		await expect(page.loadNextPage()).rejects.toThrow(
			/Unsupported pagination ordering column/,
		);
		expect(sealSubset).toHaveBeenCalledOnce();
	});
});
