import { describe, expect, it, vi } from "vitest";
import { PublicLiveQueryError } from "../query-error.js";
import type { SealedLiveQuery } from "../sealed-query.js";
import type { SealedSubset } from "../sealed-subset.js";
import type {
	LiveQueryState,
	OnDemandLiveQuerySubscription,
	OnDemandLiveQueryUpdate,
	SubsetReadResult,
} from "../types.js";
import { PaginatedSubscription } from "./subscription.js";
import type {
	PaginatedLiveQueryOptions,
	PaginatedLiveQuerySnapshot,
} from "./types.js";

interface Row {
	id: number;
	position: number;
	label?: string;
}
type Demand = { after: Row | null; limit: number };
type Update = OnDemandLiveQueryUpdate<Row>;
const grant: SealedSubset<Row> = {
	capability: "test grant",
	parentQueryFingerprint: "1".repeat(64),
	expiresAt: Infinity,
};
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
const row = (id: number, position = id, label?: string): Row => ({
	id,
	position,
	label,
});
const upsert = (value: Row) => ({
	type: "upsert" as const,
	rowId: String(value.id),
	row: value,
});
const remove = (id: number) => ({ type: "remove" as const, rowId: String(id) });
const summary = (
	rowCount: number,
	lastRow: Row | null,
): SubsetReadResult<Row> => ({
	subsetId: "1",
	snapshot: { rowCount, lastRow },
});

class Raw implements OnDemandLiveQuerySubscription<Row> {
	getColumns = () => [
		{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" as const },
		{
			name: "position",
			type_oid: 23,
			typmod: -1,
			codec: "pg_text" as const,
		},
	];
	private readonly updates = new Set<(update: Update) => void>();
	private readonly states = new Set<(state: LiveQueryState) => void>();
	constructor(
		private state: LiveQueryState = { status: "live", error: undefined },
	) {}
	readonly stopRenewing = vi.fn();
	readonly autoRenew = vi.fn(() => this.stopRenewing);
	readonly renew = vi.fn(async (_query: SealedLiveQuery<Row>) => {});
	readonly awaitTxId = vi.fn(async (_txid: string, _timeout?: number) => {});
	readonly readSubset =
		vi.fn<OnDemandLiveQuerySubscription<Row>["readSubset"]>();
	readonly unsubscribe = vi.fn(() => {
		this.setState({ status: "closed", error: undefined });
	});
	getState = () => this.state;
	setState(state: LiveQueryState) {
		this.state = state;
		for (const listener of [...this.states]) listener(state);
	}
	onUpdate = (listener: (update: Update) => void) => {
		this.updates.add(listener);
		return () => {
			this.updates.delete(listener);
		};
	};
	onStateChange = (listener: (state: LiveQueryState) => void) => {
		this.states.add(listener);
		return () => {
			this.states.delete(listener);
		};
	};
	emit(update: Update) {
		for (const listener of [...this.updates]) listener(update);
	}
	change(
		changes: Extract<Update, { type: "changes" }>["changes"],
		source: "stream" | "subset" = "stream",
		txids: readonly string[] = [],
	) {
		this.emit({
			type: "changes",
			changes,
			batch:
				source === "stream"
					? { source, txids }
					: { source, txids, subsetId: "1" },
		});
	}
	page(original: Row[], changes = original.map(upsert)) {
		this.readSubset.mockImplementationOnce(async () => {
			this.change(changes, "subset");
			return summary(original.length, original.at(-1) ?? null);
		});
	}
}
function setup(pageSize = 2, state?: LiveQueryState) {
	const raw = new Raw(state);
	const createDemand = vi.fn((demand: Demand) => demand);
	const sealSubset = vi.fn<
		PaginatedLiveQueryOptions<Row, Demand>["sealer"]["sealSubset"]
	>(async () => [grant]);
	const options: PaginatedLiveQueryOptions<Row, Demand> = {
		pageSize,
		ordering: {
			compare: (a, b) => a.position - b.position || a.id - b.id,
			createDemand,
		},
		sealer: { sealSubset },
	};
	const paginated = new PaginatedSubscription(raw, options);
	return { raw, options, paginated, createDemand, sealSubset };
}

describe("forward live pagination", () => {
	it("starts empty, ignores unloaded changes and deduplicates concurrent page loads", async () => {
		const { raw, paginated, sealSubset } = setup();
		const initial = paginated.getSnapshot();
		raw.change([upsert(row(99))]);
		expect(paginated.getSnapshot()).toBe(initial);
		expect(initial.data).toEqual([]);
		expect(initial.hasNextPage).toBeUndefined();
		raw.page([row(1), row(2)]);
		const first = paginated.loadNextPage();
		expect(paginated.loadNextPage()).toBe(first);
		expect(paginated.getSnapshot().isLoadingNextPage).toBe(true);
		await first;
		expect(sealSubset).toHaveBeenCalledTimes(1);
		expect(paginated.getSnapshot()).toMatchObject({
			data: [row(1), row(2)],
			hasNextPage: true,
			isLoadingNextPage: false,
		});
		paginated.unsubscribe();
	});

	it("continues from the original boundary when replay moves or deletes that row", async () => {
		const { raw, paginated, createDemand } = setup();
		raw.page(
			[row(1), row(2)],
			[upsert(row(1)), upsert(row(2, 20)), upsert(row(3, 1.5))],
		);
		await paginated.loadNextPage();
		expect(paginated.getSnapshot().data).toEqual([row(1), row(3, 1.5)]);
		raw.change([remove(2)]);
		raw.page([row(4, 3)]);
		await paginated.loadNextPage();
		expect(createDemand.mock.calls[1]?.[0]).toEqual({
			after: row(2),
			limit: 2,
		});
		expect(paginated.getSnapshot().data).toEqual([
			row(1),
			row(3, 1.5),
			row(4, 3),
		]);
		expect(paginated.getSnapshot().hasNextPage).toBe(false);
		paginated.unsubscribe();
	});

	it("keeps a live loaded range as rows enter, leave and reorder", async () => {
		const { raw, paginated } = setup(3);
		raw.page([row(1), row(2), row(3)]);
		await paginated.loadNextPage();
		const unchanged = paginated.getSnapshot();
		raw.change([upsert(row(99))]);
		expect(paginated.getSnapshot()).toBe(unchanged);
		raw.change([upsert(row(2, 20)), upsert(row(8, 1.5)), remove(1)]);
		expect(paginated.getSnapshot().data).toEqual([row(8, 1.5), row(3)]);
		expect(paginated.getSnapshot().hasNextPage).toBe(true);
		paginated.unsubscribe();
	});

	it("retains the complete live result after an empty first page proves the end", async () => {
		const { raw, paginated, sealSubset } = setup();
		raw.page([]);
		await paginated.loadNextPage();
		expect(paginated.getSnapshot().hasNextPage).toBe(false);
		raw.change([upsert(row(9)), upsert(row(1))]);
		expect(paginated.getSnapshot().data).toEqual([row(1), row(9)]);
		await paginated.loadNextPage();
		expect(sealSubset).toHaveBeenCalledTimes(1);
		paginated.unsubscribe();
	});

	it("orders live updates between the disjoint reads of one logical page", async () => {
		const { raw, paginated, sealSubset } = setup();
		raw.page([row(1), row(2)]);
		await paginated.loadNextPage();
		sealSubset.mockResolvedValueOnce([grant, grant]);
		const second = deferred<SubsetReadResult<Row>>();
		raw.page([row(3)]);
		raw.readSubset.mockImplementationOnce(() => second.promise);
		const load = paginated.loadNextPage();
		await vi.waitFor(() => expect(raw.readSubset).toHaveBeenCalledTimes(3));
		raw.change([upsert(row(3, 3, "newer"))], "stream", ["42"]);
		raw.change([upsert(row(4))], "subset");
		let visible = false;
		const tx = paginated.awaitTxId("00042").then(() => {
			visible = true;
		});
		let proofVisible = false;
		const proof = paginated.awaitTxId("99").then(() => {
			proofVisible = true;
		});
		await Promise.resolve();
		expect(visible).toBe(false);
		expect(proofVisible).toBe(false);
		second.resolve(summary(1, row(4)));
		await load;
		await tx;
		await proof;
		expect(proofVisible).toBe(true);
		expect(paginated.getSnapshot().data).toEqual([
			row(1),
			row(2),
			row(3, 3, "newer"),
			row(4),
		]);
		expect(visible).toBe(true);
		paginated.unsubscribe();
	});

	it("preserves the previous range and its live writes after a later read fails", async () => {
		const { raw, paginated, sealSubset, createDemand } = setup();
		raw.page([row(1), row(2)]);
		await paginated.loadNextPage();
		sealSubset.mockResolvedValueOnce([grant, grant]);
		raw.page([row(3)]);
		raw.readSubset.mockImplementationOnce(async () => {
			raw.change([upsert(row(1, 1, "changed"))], "stream", ["43"]);
			throw new Error("read failed");
		});
		await expect(paginated.loadNextPage()).rejects.toThrow("read failed");
		expect(paginated.getSnapshot().data).toEqual([
			row(1, 1, "changed"),
			row(2),
		]);
		expect(paginated.getSnapshot().nextPageError).toBeInstanceOf(Error);
		expect(paginated.getSnapshot().status).toBe("live");
		raw.page([row(3), row(4)]);
		await paginated.loadNextPage();
		expect(createDemand.mock.calls[2]?.[0].after).toEqual(row(2));
		expect(paginated.getSnapshot().nextPageError).toBeUndefined();
		paginated.unsubscribe();
	});

	it.each([
		false,
		true,
	])("preserves held live writes across refresh failure (cancellation releases newer changes: %s)", async (releaseNewer) => {
		const { raw, paginated, sealSubset, createDemand } = setup();
		raw.page([row(1), row(2)]);
		await paginated.loadNextPage();
		sealSubset.mockResolvedValueOnce([grant, grant]);
		raw.page([row(3)]);
		raw.readSubset.mockImplementationOnce((_grant, options) => {
			raw.change([upsert(row(1, 1, "held")), remove(2)], "stream", [
				"43",
			]);
			return new Promise((_resolve, reject) => {
				options?.signal?.addEventListener(
					"abort",
					() => {
						if (releaseNewer)
							raw.change([upsert(row(1, 1, "newer"))], "stream", [
								"44",
							]);
						reject(options.signal?.reason);
					},
					{ once: true },
				);
			});
		});
		const refreshFailure = new PublicLiveQueryError(
			"QUERY_REFRESH_FAILED",
			false,
			"Refresh failed",
		);
		const rejected = expect(paginated.loadNextPage()).rejects.toBe(
			refreshFailure,
		);
		await vi.waitFor(() => expect(raw.readSubset).toHaveBeenCalledTimes(3));
		raw.setState({ status: "error", error: refreshFailure });
		await rejected;
		raw.setState({ status: "live", error: undefined });
		await paginated.awaitTxId("43");
		expect(paginated.getSnapshot()).toMatchObject({
			status: "live",
			isLoadingNextPage: false,
			data: [row(1, 1, releaseNewer ? "newer" : "held")],
		});
		raw.page([row(3), row(4)]);
		await paginated.loadNextPage();
		expect(createDemand.mock.calls[2]?.[0].after).toEqual(row(2));
		paginated.unsubscribe();
	});

	it("reset rejects a load promptly even when the application's transport ignores abort", async () => {
		const { raw, paginated, sealSubset, createDemand } = setup();
		const stale = deferred<readonly [SealedSubset<Row>]>();
		sealSubset.mockReturnValueOnce(stale.promise);
		const load = paginated.loadNextPage();
		const rejected = expect(load).rejects.toThrow("reset");
		await vi.waitFor(() => expect(sealSubset).toHaveBeenCalledTimes(1));
		raw.emit({ type: "reset" });
		await rejected;
		expect(paginated.getSnapshot()).toMatchObject({
			data: [],
			isLoadingNextPage: false,
			hasNextPage: undefined,
		});
		stale.resolve([grant]);
		raw.page([row(10)]);
		await paginated.loadNextPage();
		expect(raw.readSubset).toHaveBeenCalledTimes(1);
		expect(createDemand.mock.calls[1]?.[0].after).toBeNull();
		expect(paginated.getSnapshot().data).toEqual([row(10)]);
		paginated.unsubscribe();
	});

	it("delivers snapshots synchronously, isolates listener failures and delegates renewal", async () => {
		const { raw, paginated } = setup();
		const listener = vi.fn();
		paginated.onChange(() => {
			throw new Error("listener failed");
		});
		paginated.onChange(listener);
		paginated.onChange(async () => {
			await new Promise(() => {});
		});
		raw.page([row(1)]);
		await paginated.loadNextPage();
		expect(listener.mock.calls.at(-1)?.[0].data).toEqual([row(1)]);
		expect(paginated.autoRenew()).toBe(raw.stopRenewing);
		expect(raw.autoRenew).toHaveBeenCalledTimes(1);
		paginated.unsubscribe();
		expect(raw.unsubscribe).toHaveBeenCalledTimes(1);
		expect(paginated.getSnapshot().status).toBe("closed");
	});

	it("delivers current snapshots when a live state listener starts the first page", async () => {
		const { raw, paginated, sealSubset } = setup(2, {
			status: "connecting",
			error: undefined,
		});
		const sealed = deferred<readonly [SealedSubset<Row>]>();
		sealSubset.mockReturnValueOnce(sealed.promise);
		let load: Promise<void> | undefined;
		paginated.onStateChange((state) => {
			if (state.status === "live") load = paginated.loadNextPage();
		});
		const stateListener = vi.fn(
			(state: LiveQueryState) =>
				state.status === paginated.getState().status,
		);
		paginated.onStateChange(stateListener);
		const listener = vi.fn(
			(snapshot: PaginatedLiveQuerySnapshot<Row>) =>
				snapshot === paginated.getSnapshot(),
		);
		paginated.onChange(listener);
		raw.page([row(1)]);
		raw.setState({ status: "live", error: undefined });
		const loading = listener.mock.calls.map(
			([snapshot]) => snapshot.isLoadingNextPage,
		);
		expect(paginated.getSnapshot().isLoadingNextPage).toBe(true);
		expect(load).toBeDefined();
		sealed.resolve([grant]);
		await load;
		expect(loading).toEqual([true]);
		expect(listener.mock.results.map(({ value }) => value)).toEqual([
			true,
			true,
		]);
		expect(paginated.getSnapshot()).toMatchObject({
			data: [row(1)],
			isLoadingNextPage: false,
		});
		expect(stateListener.mock.calls.map(([state]) => state.status)).toEqual(
			["live"],
		);
		expect(stateListener.mock.results.map(({ value }) => value)).toEqual([
			true,
		]);
		const current = paginated.getSnapshot();
		raw.setState({ status: "live", error: undefined });
		expect(paginated.getSnapshot()).toBe(current);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(stateListener).toHaveBeenCalledTimes(1);
		paginated.unsubscribe();
	});

	it("does not deliver an obsolete live state after an earlier state listener closes", () => {
		const { raw, paginated } = setup(2, {
			status: "connecting",
			error: undefined,
		});
		paginated.onStateChange((state) => {
			if (state.status === "live") paginated.unsubscribe();
		});
		const listener = vi.fn(
			(state: LiveQueryState) =>
				state.status === paginated.getState().status,
		);
		paginated.onStateChange(listener);
		raw.setState({ status: "live", error: undefined });
		expect(listener.mock.calls.map(([state]) => state.status)).toEqual([
			"closed",
		]);
		expect(listener.mock.results.map(({ value }) => value)).toEqual([true]);
	});

	it("does not repeat a state after reentrant lifecycle transitions return to it", () => {
		const { raw, paginated } = setup(2, {
			status: "connecting",
			error: undefined,
		});
		let reentered = false;
		paginated.onStateChange((state) => {
			if (state.status !== "live" || reentered) return;
			reentered = true;
			raw.setState({ status: "stale", error: undefined });
			raw.setState({ status: "live", error: undefined });
		});
		const listener = vi.fn();
		paginated.onStateChange(listener);
		raw.setState({ status: "live", error: undefined });
		expect(listener.mock.calls.map(([state]) => state.status)).toEqual([
			"stale",
			"live",
		]);
		paginated.unsubscribe();
	});

	it("uses the original short page to prove the end even when replay inserts more rows", async () => {
		const { raw, paginated } = setup();
		raw.page([row(1)], [upsert(row(1)), upsert(row(2)), upsert(row(3))]);
		await paginated.loadNextPage();
		expect(paginated.getSnapshot()).toMatchObject({
			data: [row(1), row(2), row(3)],
			hasNextPage: false,
		});
		paginated.unsubscribe();
	});

	it("can close from the loading listener before any sealing work starts", async () => {
		const { paginated, sealSubset, raw } = setup();
		paginated.onChange((snapshot) => {
			if (snapshot.isLoadingNextPage) paginated.unsubscribe();
		});
		const listener = vi.fn(
			(snapshot: PaginatedLiveQuerySnapshot<Row>) =>
				snapshot === paginated.getSnapshot(),
		);
		paginated.onChange(listener);
		await expect(paginated.loadNextPage()).rejects.toThrow("closed");
		expect(
			listener.mock.calls.map(([snapshot]) => snapshot.status),
		).toEqual(["closed"]);
		expect(listener.mock.results.map(({ value }) => value)).toEqual([true]);
		expect(sealSubset).not.toHaveBeenCalled();
		expect(raw.readSubset).not.toHaveBeenCalled();
	});

	it("a completed-page listener can unsubscribe without rejecting the delivered load", async () => {
		const { paginated, raw } = setup();
		paginated.onChange((snapshot) => {
			if (snapshot.data.length > 0) paginated.unsubscribe();
		});
		raw.page([row(1)]);
		await expect(paginated.loadNextPage()).resolves.toBeUndefined();
		expect(paginated.getSnapshot()).toMatchObject({
			status: "closed",
			data: [row(1)],
		});
	});

	it("comparison failure preserves the last atomic data and reports a terminal error", async () => {
		const { paginated, raw, options } = setup();
		raw.page([row(1), row(2)]);
		await paginated.loadNextPage();
		const data = paginated.getSnapshot().data;
		vi.spyOn(options.ordering, "compare").mockImplementation(
			() => Number.NaN,
		);
		raw.change([upsert(row(3, 1.5))]);
		expect(paginated.getSnapshot().data).toBe(data);
		expect(paginated.getSnapshot().error).toMatchObject({
			code: "pagination_ordering_failed",
			retryable: false,
		});
		expect(raw.unsubscribe).toHaveBeenCalledTimes(1);
		paginated.unsubscribe();
	});
});
