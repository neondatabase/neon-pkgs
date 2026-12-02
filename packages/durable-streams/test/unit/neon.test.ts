import { afterEach, expect, test, vi } from "vitest";
import { createNeonRealtimeNotifier } from "../../src/neon.js";

const sdk = vi.hoisted(() => ({
	subscribe: vi.fn(),
	close: vi.fn(),
	create: vi.fn(),
}));
vi.mock("@neon/realtime/server", () => ({
	rawSql: (sql: string) => sql,
	createRealtime: (options: unknown) => {
		sdk.create(options);
		return { subscribe: sdk.subscribe, close: sdk.close };
	},
}));
afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});
function subscription(version: string) {
	let changed = () => {};
	let state = (_value: unknown) => {};
	return {
		getSnapshot: () => ({
			status: "live",
			data: [
				{
					id: "id",
					tail_offset: version,
					change_version: version,
					closed: false,
					deleted_at: null,
				},
			],
		}),
		onChange: (callback: () => void) => {
			changed = callback;
		},
		onStateChange: (callback: (value: unknown) => void) => {
			state = callback;
		},
		awaitRows: async () => {},
		unsubscribe: vi.fn(),
		changed: () => changed(),
		fail: () => state({ status: "error", error: new Error("lost watch") }),
	};
}
test("failed head watches recover for overlapping readers and quiet traffic reuses the connection", async () => {
	vi.useFakeTimers();
	const first = subscription("0"),
		second = subscription("1"),
		third = subscription("2");
	sdk.subscribe
		.mockResolvedValueOnce(first)
		.mockResolvedValueOnce(second)
		.mockResolvedValueOnce(third)
		.mockResolvedValueOnce(subscription("3"));
	const notifier = createNeonRealtimeNotifier({
		url: "https://realtime.test",
		secret: "fixture",
		database: "test",
		onError: () => {},
	});
	const one = vi.fn(),
		two = vi.fn(),
		input = { schema: "fixture", tenantId: "tenant", streamId: "id" };
	try {
		const a = notifier.watch(input, one),
			b = notifier.watch(input, two);
		await a.ready;
		await b.ready;
		first.fail();
		await vi.advanceTimersByTimeAsync(1000);
		expect(sdk.subscribe).toHaveBeenCalledTimes(2);
		expect(one).toHaveBeenLastCalledWith(
			expect.objectContaining({ version: "1" }),
		);
		expect(two).toHaveBeenLastCalledWith(
			expect.objectContaining({ version: "1" }),
		);
		one.mockClear();
		first.changed();
		expect(one).not.toHaveBeenCalled();
		a.close();
		b.close();
		expect(sdk.close).not.toHaveBeenCalled();
		const c = notifier.watch(input, one);
		await c.ready;
		expect(sdk.create).toHaveBeenCalledOnce();
		expect(sdk.create).toHaveBeenCalledWith({
			url: "https://realtime.test",
			secret: "fixture",
			db: "test",
			wrapper: "durable_streams",
		});
		c.close();
		await vi.advanceTimersByTimeAsync(30000);
		expect(sdk.close).toHaveBeenCalledOnce();
		const recreated = notifier.watch(input, one);
		await recreated.ready;
		expect(sdk.create).toHaveBeenCalledTimes(2);
		expect(sdk.create).toHaveBeenLastCalledWith(
			expect.objectContaining({ wrapper: "durable_streams" }),
		);
		recreated.close();
	} finally {
		notifier.close();
	}
});
test("closing the last reader cancels a failed head watch's scheduled retry", async () => {
	vi.useFakeTimers();
	const initial = subscription("0");
	sdk.subscribe.mockResolvedValueOnce(initial);
	const notifier = createNeonRealtimeNotifier({
		url: "https://realtime.test",
		secret: "fixture",
		database: "test",
		onError: () => {},
	});
	try {
		const watch = notifier.watch(
			{ schema: "fixture", tenantId: "tenant", streamId: "id" },
			() => {},
		);
		await watch.ready;
		initial.fail();
		watch.close();
		await vi.advanceTimersByTimeAsync(1000);
		expect(sdk.subscribe).toHaveBeenCalledOnce();
	} finally {
		notifier.close();
	}
});

test("readers joining a scheduled retry and after recovery use the new readiness promise", async () => {
	vi.useFakeTimers();
	const recovered = subscription("1");
	let receiveRows!: () => void;
	recovered.awaitRows = () =>
		new Promise<void>((resolve) => {
			receiveRows = resolve;
		});
	const failure = new Error("initial connect failed");
	sdk.subscribe
		.mockRejectedValueOnce(failure)
		.mockResolvedValueOnce(recovered);
	const notifier = createNeonRealtimeNotifier({
		url: "https://realtime.test",
		secret: "fixture",
		database: "test",
		onError: () => {},
	});
	const input = { schema: "fixture", tenantId: "tenant", streamId: "id" };
	try {
		const first = notifier.watch(input, vi.fn());
		await expect(first.ready).rejects.toBe(failure);
		const listener = vi.fn();
		const joining = notifier.watch(input, listener);
		const ready = vi.fn();
		void joining.ready.then(ready, ready);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdk.subscribe).toHaveBeenCalledOnce();
		expect(ready).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(sdk.subscribe).toHaveBeenCalledTimes(2);
		expect(ready).not.toHaveBeenCalled();
		receiveRows();
		await expect(joining.ready).resolves.toBeUndefined();
		expect(listener).toHaveBeenLastCalledWith(
			expect.objectContaining({ version: "1" }),
		);
		const lateListener = vi.fn();
		const late = notifier.watch(input, lateListener);
		await expect(late.ready).resolves.toBeUndefined();
		await vi.advanceTimersByTimeAsync(0);
		expect(lateListener).toHaveBeenLastCalledWith(
			expect.objectContaining({ version: "1" }),
		);
		expect(sdk.subscribe).toHaveBeenCalledTimes(2);
	} finally {
		notifier.close();
	}
	expect(recovered.unsubscribe).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

test.each([
	"last reader",
	"notifier",
])("closing the %s settles readiness and releases a scheduled retry", async (owner) => {
	vi.useFakeTimers();
	const failure = new Error("initial connect failed");
	sdk.subscribe.mockRejectedValueOnce(failure);
	const notifier = createNeonRealtimeNotifier({
		url: "https://realtime.test",
		secret: "fixture",
		database: "test",
		onError: () => {},
	});
	const input = { schema: "fixture", tenantId: "tenant", streamId: "id" };
	try {
		const first = notifier.watch(input, vi.fn());
		await expect(first.ready).rejects.toBe(failure);
		const joining = notifier.watch(input, vi.fn());
		if (owner === "last reader") {
			first.close();
			joining.close();
		} else notifier.close();
		await expect(joining.ready).resolves.toBeUndefined();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(sdk.subscribe).toHaveBeenCalledOnce();
		expect(sdk.close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		notifier.close();
	}
});

test("closing during a retry releases a subscription that arrives late", async () => {
	vi.useFakeTimers();
	const failure = new Error("initial connect failed");
	const late = subscription("1");
	let subscribed!: (value: ReturnType<typeof subscription>) => void;
	sdk.subscribe.mockRejectedValueOnce(failure).mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				subscribed = resolve;
			}),
	);
	const notifier = createNeonRealtimeNotifier({
		url: "https://realtime.test",
		secret: "fixture",
		database: "test",
		onError: () => {},
	});
	const input = { schema: "fixture", tenantId: "tenant", streamId: "id" };
	const listener = vi.fn();
	try {
		const first = notifier.watch(input, listener);
		await expect(first.ready).rejects.toBe(failure);
		const joining = notifier.watch(input, listener);
		await vi.advanceTimersByTimeAsync(1000);
		notifier.close();
		await expect(joining.ready).resolves.toBeUndefined();
		subscribed(late);
		await vi.advanceTimersByTimeAsync(0);
		expect(late.unsubscribe).toHaveBeenCalledOnce();
		late.changed();
		late.fail();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(listener).not.toHaveBeenCalled();
		expect(sdk.subscribe).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		notifier.close();
	}
});

test("closing a retry waiting for rows releases its subscription and readiness", async () => {
	vi.useFakeTimers();
	const failure = new Error("initial connect failed");
	const pending = subscription("1");
	pending.awaitRows = vi.fn(
		() =>
			new Promise<void>((_resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error("timeout")),
					20_000,
				);
				pending.unsubscribe.mockImplementation(() => {
					clearTimeout(timer);
					reject(new Error("subscription closed"));
				});
			}),
	);
	sdk.subscribe.mockRejectedValueOnce(failure).mockResolvedValueOnce(pending);
	const notifier = createNeonRealtimeNotifier({
		url: "https://realtime.test",
		secret: "fixture",
		database: "test",
		onError: () => {},
	});
	const input = { schema: "fixture", tenantId: "tenant", streamId: "id" };
	const listener = vi.fn();
	try {
		const first = notifier.watch(input, listener);
		await expect(first.ready).rejects.toBe(failure);
		const joining = notifier.watch(input, listener);
		await vi.advanceTimersByTimeAsync(1000);
		expect(pending.awaitRows).toHaveBeenCalledOnce();
		notifier.close();
		await expect(joining.ready).resolves.toBeUndefined();
		expect(pending.unsubscribe).toHaveBeenCalledOnce();
		pending.changed();
		pending.fail();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(listener).not.toHaveBeenCalled();
		expect(sdk.subscribe).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		notifier.close();
	}
});
