import { afterEach, expect, test, vi } from "vitest";
import { createNeonRealtimeNotifier } from "../../src/neon.js";

const sdk = vi.hoisted(() => ({
	subscribe: vi.fn(),
	close: vi.fn(),
	create: vi.fn(),
}));
vi.mock("@neon/realtime/server", () => ({
	rawSql: (sql: string) => sql,
	createRealtime: () => {
		sdk.create();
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
		.mockResolvedValueOnce(third);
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
		c.close();
		await vi.advanceTimersByTimeAsync(30000);
		expect(sdk.close).toHaveBeenCalledOnce();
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
