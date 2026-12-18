import { expect, test, vi } from "vitest";
import { LiveReads, responseCursor } from "../../src/live.js";
import type { PostgresStreamStore, ReadResult } from "../../src/store.js";

test("CDN cursors advance past echoed future intervals without losing integer precision", () => {
	const future = "9999999999999999999999999999999999999999";
	expect(BigInt(responseCursor(future))).toBeGreaterThan(BigInt(future));
	const current = responseCursor(null);
	expect(BigInt(responseCursor(current))).toBeGreaterThan(BigInt(current));
	expect(responseCursor("invalid", Date.UTC(2024, 9, 9) + 20_000)).toBe("1");
});

test.each([
	false,
	true,
])("cancellation retains reader capacity until detached replay settles (failure=%s)", async (failure) => {
	const entered = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>();
	const releaseLease = vi.fn(async () => {});
	const closeWatch = vi.fn(),
		closeAppends = vi.fn(),
		report = vi.fn();
	const watchAppends = vi.fn(() => ({
		ready: Promise.resolve(),
		close: closeAppends,
	}));
	const initial = {
		stream: {
			id: "00000000-0000-4000-8000-000000000001",
			change_version: "0",
			content_type: "text/plain",
			closed: false,
			ttl_seconds: null,
			expires_at: null,
		} as never,
		body: Buffer.alloc(0),
		next: "0000000000000000_0000000000000000",
		upToDate: true,
		hasData: false,
		validatedAt: performance.now(),
		validUntil: Infinity,
	} satisfies ReadResult;
	const store = {
		reserveRead: () => () => {},
		reserveBody: () => () => {},
		guard: {
			async run(
				_options: unknown,
				work: (client: unknown) => Promise<unknown>,
			) {
				return work({
					query: async () => ({
						rows: [{ max_readers: 1 }],
						rowCount: 1,
					}),
				});
			},
			releaseLiveLease: releaseLease,
			snapshot: async () => ({}),
		},
		read: async () => initial,
		async readGeneration() {
			entered.resolve();
			await resume.promise;
			if (failure)
				throw new Error("Replay unavailable after cancellation");
			return initial;
		},
	} as unknown as PostgresStreamStore;
	const live = new LiveReads(
		store,
		"fixture",
		{
			maxReaders: 1,
			fallbackIntervalMs: 60_000,
			notifier: {
				watch: () => ({ ready: Promise.resolve(), close: closeWatch }),
				watchAppends,
			},
		},
		report,
	);
	const request = () =>
		new Request("https://fixture.test/v1/stream/a?live=sse&offset=now");
	const response = await live.serve(request(), "tenant", "a", "now");
	const reader = response.body!.getReader();
	try {
		await reader.read();
		await entered.promise;
		await reader.cancel();
		expect(closeWatch).toHaveBeenCalledOnce();
		expect(closeAppends).toHaveBeenCalledOnce();
		expect(releaseLease).not.toHaveBeenCalled();
		await expect(
			live.serve(request(), "tenant", "a", "now"),
		).rejects.toMatchObject({ code: "LIVE_LIMIT" });
		resume.resolve();
		await live.drain();
		expect(releaseLease).toHaveBeenCalledOnce();
		expect(watchAppends).toHaveBeenCalledOnce();
		expect(closeAppends).toHaveBeenCalledOnce();
		const next = await live.serve(request(), "tenant", "a", "now");
		await next.body!.cancel();
		await live.drain();
		expect(report).not.toHaveBeenCalled();
	} finally {
		resume.resolve();
		await reader.cancel();
		live.close();
		await live.drain();
	}
});

test("80 readers forward one committed append without reserving 80 replay plans", async () => {
	const { ReplayBudget } = await import("../../src/replay-budget.js");
	const { ZERO_OFFSET, advanceOffset } = await import("../../src/offset.js");
	const budget = new ReplayBudget(256 * 1024 * 1024);
	const callbacks: ((
		update: import("../../src/neon.js").AppendUpdate,
	) => void)[] = [];
	let publishHead:
		| ((head: import("../../src/neon.js").StreamHead) => void)
		| undefined;
	const id = "00000000-0000-4000-8000-000000000001";
	const next = advanceOffset(ZERO_OFFSET);
	const initial = {
		stream: {
			id,
			change_version: "0",
			tail_offset: ZERO_OFFSET,
			content_type: "text/plain",
			closed: false,
			ttl_seconds: null,
			expires_at: null,
		} as never,
		body: Buffer.alloc(0),
		next: ZERO_OFFSET,
		upToDate: true,
		hasData: false,
		validatedAt: performance.now(),
		validUntil: Infinity,
	} satisfies ReadResult;
	const reserveRead = vi.fn(() => budget.acquire(10 * 1024 * 1024));
	const readGeneration = vi.fn(async () => initial);
	const report = vi.fn();
	const store = {
		reserveRead,
		reserveBody: (bytes: number) => budget.acquire(bytes),
		read: async () => initial,
		readGeneration,
		replayLimits: { maxBytes: 2 * 1024 * 1024, maxFrames: 8192 },
		guard: {
			async run(_options: unknown, work: (client: unknown) => unknown) {
				return work({
					query: async () => ({
						rows: [{ max_readers: 80 }],
						rowCount: 1,
					}),
				});
			},
			snapshot: async () => ({}),
			releaseLiveLease: async () => {},
		},
	} as unknown as PostgresStreamStore;
	const live = new LiveReads(
		store,
		"fixture",
		{
			maxReaders: 80,
			validationIntervalMs: 60000,
			fallbackIntervalMs: 60000,
			notifier: {
				watch: (_input, listener) => {
					publishHead = listener;
					return { ready: Promise.resolve(), close() {} };
				},
				watchAppends: (_input, callback) => {
					callbacks.push(callback);
					return { ready: Promise.resolve(), close() {} };
				},
			},
		},
		report,
	);
	const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
	try {
		// Stagger setup so the test isolates synchronized forwarding rather than
		// legitimate contention during the initial durable replay.
		for (let index = 0; index < 80; index++) {
			const response = await live.serve(
				new Request(
					"https://fixture.test/v1/stream/a?live=sse&offset=now",
				),
				"tenant",
				"a",
				"now",
			);
			const reader = response.body!.getReader();
			readers.push(reader);
			await reader.read();
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		const planning = reserveRead.mock.calls.length;
		const replays = readGeneration.mock.calls.length;
		const received = readers.map(async (reader) => {
			let text = "";
			while (!text.includes("data:payload")) {
				const result = await reader.read();
				expect(result.done).toBe(false);
				text += Buffer.from(result.value!).toString();
			}
		});
		publishHead!({
			streamId: id,
			offset: next,
			version: "1",
			closed: false,
			deleted: false,
		});
		for (const callback of callbacks)
			callback({
				type: "changes",
				rows: [
					{
						rowId: "row",
						streamId: id,
						start: ZERO_OFFSET,
						end: next,
						payload: Buffer.from("payload"),
						messageEnds: null,
					},
				],
				removed: [],
			});
		await Promise.all(received);
		expect(reserveRead).toHaveBeenCalledTimes(planning);
		expect(readGeneration).toHaveBeenCalledTimes(replays);
		expect(report).not.toHaveBeenCalled();
	} finally {
		await Promise.all(readers.map((reader) => reader.cancel()));
		live.close();
		await live.drain();
	}
	expect(budget.activeBytes).toBe(0);
	expect(budget.activeRequests).toBe(0);
});
