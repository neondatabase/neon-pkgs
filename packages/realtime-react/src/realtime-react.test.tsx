// @vitest-environment jsdom

import type {
	AutoRenewingSubscription,
	AutoRenewOptions,
	LiveQuerySnapshot,
	LiveQueryState,
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	OnDemandLiveQueryOptions,
	OnDemandLiveQuerySubscription,
	QuerySealer,
	RawLiveQuerySubscription,
	RawLiveQueryUpdate,
	RealtimeClient,
	RealtimeLogEntry,
	SealedLiveQuery,
} from "@neon/realtime/client";
import {
	createRealtimeClient,
	QueryRefreshController,
} from "@neon/realtime/client";
import { act, cleanup, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
	RealtimeProvider,
	type UseLiveQueryResult,
	useLiveQuery,
	useRealtimeClient,
} from "./index.js";
import { ReactLiveQueryStore } from "./live-query-store.js";

interface MessageRow {
	readonly id: number;
	readonly title: string;
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Realtime React integration", () => {
	it("preserves the server sequence through the real materialized client", () => {
		const wire = wireClient();
		const results: UseLiveQueryResult<MessageRow>[] = [];
		try {
			render(
				<RealtimeProvider client={wire.client}>
					<Messages
						query={query("ordered")}
						observe={(result) => results.push(result)}
					/>
				</RealtimeProvider>,
			);
			act(() =>
				wire.baseline(
					["a", "b", "c", "d"].map((id, index) => ({
						row_key: id.repeat(64),
						values: [String(index + 1), id],
					})),
				),
			);
			act(() => {
				wire.receive({ type: "open", publication_id: "rotation" });
				wire.receive({
					type: "keyed_results",
					publication_id: "rotation",
					index: 0,
					txids: ["42"],
					targets: [{ live_id: "1", epoch: "1", sequence: "1" }],
					changes: [
						{
							op: "move",
							row_key: "c".repeat(64),
							after_row_key: null,
						},
						{
							op: "move",
							row_key: "d".repeat(64),
							after_row_key: "c".repeat(64),
						},
					],
				});
			});
			expect(screen.getByText("live:a")).toBeTruthy();
			act(() =>
				wire.receive({
					type: "commit",
					publication_id: "rotation",
					body_count: 1,
					frontier: { lsn: "0/10" },
				}),
			);
			expect(screen.getByText("live:c")).toBeTruthy();
			expect(results.at(-1)?.data?.map((row) => row.title)).toEqual([
				"c",
				"d",
				"a",
				"b",
			]);
		} finally {
			wire.client.close();
		}
	});

	it("confirms no-op progress through the real client without notifying row listeners", async () => {
		const wire = wireClient();
		let observed: UseLiveQueryResult<MessageRow> | undefined;
		const observe = vi.fn((result: UseLiveQueryResult<MessageRow>) => {
			observed = result;
		});
		try {
			const view = render(
				<RealtimeProvider client={wire.client}>
					<Messages query={query("progress")} observe={observe} />
				</RealtimeProvider>,
			);
			act(() => wire.baseline());
			if (!observed)
				throw new Error("Expected the live query hook to render");
			const { utils } = observed;
			const onUpdate = vi.fn();
			const onChange = vi.fn();
			utils.onUpdate(onUpdate);
			utils.onChange(onChange);
			observe.mockClear();
			const pending = utils.awaitTxId("42");
			await act(async () => {
				wire.receive({
					type: "progress",
					mvcc: { xmin: "43", xmax: "43", xip: [] },
				});
				await pending;
			});
			await expect(utils.awaitTxId("41")).resolves.toBeUndefined();
			expect(onUpdate).not.toHaveBeenCalled();
			expect(onChange).not.toHaveBeenCalled();
			expect(observe).not.toHaveBeenCalled();
			expect(screen.getByText("live:before")).toBeTruthy();

			const followingNoOp = utils.awaitTxId("44").then(() => {
				expect(utils.getSnapshot().data).toEqual([
					{ id: 1, title: "after" },
				]);
			});
			await act(async () => {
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
							values: ["1", "after"],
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
				await followingNoOp;
			});
			expect(screen.getByText("live:after")).toBeTruthy();
			expect(onUpdate).toHaveBeenCalledOnce();
			expect(onChange).toHaveBeenCalledOnce();

			const cancelled = expect(utils.awaitTxId("100")).rejects.toThrow(
				"subscription is closed",
			);
			view.unmount();
			await cancelled;
		} finally {
			act(() => wire.client.close());
		}
	});

	it("reads the current subscription snapshot inside update and state observers", () => {
		const wire = wireClient();
		let observed: UseLiveQueryResult<MessageRow> | undefined;
		const view = render(
			<RealtimeProvider client={wire.client}>
				<Messages
					query={query("observer reads")}
					observe={(result) => {
						observed = result;
					}}
				/>
			</RealtimeProvider>,
		);
		try {
			act(() => wire.baseline());
			if (!observed) throw new Error("Expected the query to render");
			const { utils } = observed;
			const observedUpdates: LiveQuerySnapshot<MessageRow>[] = [];
			const observedStates: Array<{
				event: LiveQueryState;
				current: LiveQueryState;
				snapshot: LiveQuerySnapshot<MessageRow>;
			}> = [];
			utils.onUpdate(() => observedUpdates.push(utils.getSnapshot()));
			utils.onStateChange((event) =>
				observedStates.push({
					event,
					current: utils.getState(),
					snapshot: utils.getSnapshot(),
				}),
			);
			act(() => {
				wire.receive({
					type: "open",
					publication_id: "observer-change",
				});
				wire.receive({
					type: "keyed_results",
					publication_id: "observer-change",
					index: 0,
					txids: ["42"],
					targets: [{ live_id: "1", epoch: "1", sequence: "1" }],
					changes: [
						{
							op: "upsert",
							row_key: "a".repeat(64),
							values: ["1", "after"],
						},
					],
				});
				wire.receive({
					type: "commit",
					publication_id: "observer-change",
					body_count: 1,
					frontier: { lsn: "0/10" },
				});
				wire.receive({
					type: "subscription_error",
					live_id: "1",
					code: "authorization_expired",
					message: "expired",
				});
			});

			const data = [{ id: 1, title: "after" }];
			const stale = { status: "stale", error: undefined };
			expect({ observedUpdates, observedStates }).toEqual({
				observedUpdates: [{ status: "live", error: undefined, data }],
				observedStates: [
					{
						event: stale,
						current: stale,
						snapshot: { ...stale, data },
					},
				],
			});
		} finally {
			view.unmount();
			wire.client.close();
		}
	});

	it("renders preloaded data and exposes materialized subscription utilities", async () => {
		const client = new TestClient<MessageRow>();
		let observed: UseLiveQueryResult<MessageRow> | undefined;
		render(
			<RealtimeProvider client={client}>
				<Messages
					query={query("query-1")}
					initialData={[{ id: 1, title: "server" }]}
					observe={(result) => {
						observed = result;
					}}
				/>
			</RealtimeProvider>,
		);

		expect(screen.getByText("connecting:server")).toBeTruthy();
		expectTypeOf(observed).toEqualTypeOf<
			UseLiveQueryResult<MessageRow> | undefined
		>();
		expect(observed?.utils).not.toHaveProperty("unsubscribe");
		await expect(observed?.utils.awaitTxId("42")).resolves.toBeUndefined();
		expect(client.latest().awaitTxId).toHaveBeenCalledWith("42", undefined);
		const matches = (rows: readonly MessageRow[]) => rows.length > 0;
		await expect(
			observed?.utils.awaitRows(matches),
		).resolves.toBeUndefined();
		expect(client.latest().awaitRows).toHaveBeenCalledWith(
			matches,
			undefined,
		);

		act(() => {
			client.latest().publish({
				status: "live",
				error: undefined,
				data: [{ id: 1, title: "stream" }],
			});
		});
		expect(screen.getByText("live:stream")).toBeTruthy();
	});

	it("replaces subscriptions when query identity changes", () => {
		const client = new TestClient<MessageRow>();
		const first = query("query-1");
		const view = render(
			<RealtimeProvider client={client}>
				<Messages query={first} />
			</RealtimeProvider>,
		);
		const firstSubscription = client.latest();
		act(() => {
			firstSubscription.publish({
				status: "live",
				error: undefined,
				data: [{ id: 1, title: "first" }],
			});
		});
		expect(screen.getByText("live:first")).toBeTruthy();

		view.rerender(
			<RealtimeProvider client={client}>
				<Messages query={query("query-2")} />
			</RealtimeProvider>,
		);

		expect(firstSubscription.unsubscribed).toBe(true);
		expect(client.subscriptions).toHaveLength(2);
		expect(screen.getByText("connecting:none")).toBeTruthy();
	});

	it("does not restart when only the refresh callback changes", () => {
		const client = new TestClient<MessageRow>();
		const currentQuery = query("query-1", 3_000);
		const view = render(
			<RealtimeProvider client={client}>
				<Messages
					query={currentQuery}
					refreshQuery={async () => query("refresh-1")}
				/>
			</RealtimeProvider>,
		);

		view.rerender(
			<RealtimeProvider client={client}>
				<Messages
					query={currentQuery}
					refreshQuery={async () => query("refresh-2")}
				/>
			</RealtimeProvider>,
		);

		expect(client.subscriptions).toHaveLength(1);
	});

	it("preserves an in-flight seal across callback rerenders and uses the newest callback next", async () => {
		vi.useFakeTimers();
		const client = new TestClient<MessageRow>();
		const currentQuery = query("initial", 1);
		let resolve!: (query: SealedLiveQuery<MessageRow>) => void;
		const refreshQuery = vi.fn(
			() =>
				new Promise<SealedLiveQuery<MessageRow>>((done) => {
					resolve = done;
				}),
		);
		const nextRefresh = vi.fn(
			() => new Promise<SealedLiveQuery<MessageRow>>(() => {}),
		);
		const view = render(
			<RealtimeProvider client={client}>
				<Messages query={currentQuery} refreshQuery={refreshQuery} />
			</RealtimeProvider>,
		);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(refreshQuery).toHaveBeenCalledOnce();
		for (let index = 0; index < 3; index++) {
			view.rerender(
				<RealtimeProvider client={client}>
					<Messages
						query={currentQuery}
						refreshQuery={() => nextRefresh()}
					/>
				</RealtimeProvider>,
			);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
		}
		const replacement = query("first replacement", 12);
		await act(async () => {
			resolve(replacement);
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(client.latest().renewals).toEqual([replacement]);
		expect(nextRefresh).not.toHaveBeenCalled();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(2_000);
		});
		expect(nextRefresh).toHaveBeenCalledOnce();
		view.unmount();
	});

	it("refreshes an expiring query through renew", async () => {
		const client = new TestClient<MessageRow>();
		const replacement = query("query-2", 3_000);
		const refreshQuery = vi.fn(async () => replacement);
		render(
			<RealtimeProvider client={client}>
				<Messages
					query={query("query-1", 9)}
					refreshQuery={refreshQuery}
				/>
			</RealtimeProvider>,
		);

		await act(async () => {
			await eventually(() => expect(refreshQuery).toHaveBeenCalledOnce());
		});
		expect(client.latest().renewals).toEqual([replacement]);
		expect(screen.getByText("connecting:none")).toBeTruthy();
	});

	it("uses the subscription diagnostic context for query refreshes", async () => {
		vi.stubGlobal("WebSocket", SilentWebSocket);
		const entries: RealtimeLogEntry[] = [];
		const client = createRealtimeClient({
			url: "ws://live.test/v1",
			logLevel: "debug",
			logger: (entry) => entries.push(entry),
		});
		const view = render(
			<RealtimeProvider client={client}>
				<Messages
					query={query("query-1", 9)}
					refreshQuery={async () => query("query-2")}
				/>
			</RealtimeProvider>,
		);

		await act(async () => {
			await eventually(() =>
				expect(
					entries.some(
						(entry) =>
							entry.event === "query_refresh_callback_succeeded",
					),
				).toBe(true),
			);
		});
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

		view.unmount();
		client.close();
	});

	it("retains a fresh capability across store recreation of its subscription", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("WebSocket", SilentWebSocket);
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscribe = vi.spyOn(client, "subscribe");
		const store = new ReactLiveQueryStore(client, query("initial", 11));
		const replacement = query("replacement");
		const refresh = vi.fn(async () => replacement);
		store.setRefreshCallback(refresh);
		const detach = store.subscribe(() => {});
		await vi.advanceTimersByTimeAsync(1_000);
		expect(refresh).toHaveBeenCalledOnce();
		detach();
		const detachAgain = store.subscribe(() => {});
		expect(subscribe.mock.calls[1]?.[0]).toBe(replacement);
		detachAgain();
		client.close();
	});

	it("uses a replacement refresh callback without recreating the subscription", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("WebSocket", SilentWebSocket);
		const client = createRealtimeClient({ url: "ws://live.test/v1" });
		const subscribe = vi.spyOn(client, "subscribe");
		const store = new ReactLiveQueryStore(client, query("initial", 11));
		const first = vi.fn(async () => query("first"));
		const second = vi.fn(async () => query("second"));
		store.setRefreshCallback(first);
		const detach = store.subscribe(() => {});
		store.setRefreshCallback(second);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledOnce();
		expect(subscribe).toHaveBeenCalledOnce();
		detach();
		client.close();
	});

	it("owns subscription cleanup", () => {
		const client = new TestClient<MessageRow>();
		const view = render(
			<RealtimeProvider client={client}>
				<Messages query={query("query-1")} />
			</RealtimeProvider>,
		);
		const subscription = client.latest();
		view.unmount();
		expect(subscription.unsubscribed).toBe(true);
	});

	it("renders preloaded server snapshots without opening a subscription", () => {
		const client = new TestClient<MessageRow>();
		const html = renderToString(
			<RealtimeProvider client={client}>
				<Messages
					query={query("query-1")}
					initialData={[{ id: 1, title: "server" }]}
				/>
			</RealtimeProvider>,
		);

		expect(html).toContain("connecting");
		expect(html).toContain("server");
		expect(client.subscriptions).toHaveLength(0);
	});

	it("throws outside a provider", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});

		expect(() => render(<Messages query={query("query-1")} />)).toThrow(
			"useLiveQuery requires a RealtimeProvider",
		);
	});
});

describe("useRealtimeClient", () => {
	it("returns the client passed to the provider", () => {
		const client = new TestClient<MessageRow>();
		const observe = vi.fn();
		render(
			<RealtimeProvider client={client}>
				<ClientReader observe={observe} />
			</RealtimeProvider>,
		);

		expect(observe).toHaveBeenCalledOnce();
		expect(observe.mock.lastCall?.[0]).toBe(client);
	});

	it("reads the nearest provider", () => {
		const outer = new TestClient<MessageRow>();
		const inner = new TestClient<MessageRow>();
		const observeOuter = vi.fn();
		const observeInner = vi.fn();
		render(
			<RealtimeProvider client={outer}>
				<ClientReader observe={observeOuter} />
				<RealtimeProvider client={inner}>
					<ClientReader observe={observeInner} />
				</RealtimeProvider>
			</RealtimeProvider>,
		);

		expect(observeOuter.mock.lastCall?.[0]).toBe(outer);
		expect(observeInner.mock.lastCall?.[0]).toBe(inner);
	});

	it("returns the same client across re-renders", () => {
		const client = new TestClient<MessageRow>();
		const observe = vi.fn();
		const view = render(
			<RealtimeProvider client={client}>
				<ClientReader observe={observe} label="first" />
			</RealtimeProvider>,
		);
		view.rerender(
			<RealtimeProvider client={client}>
				<ClientReader observe={observe} label="second" />
			</RealtimeProvider>,
		);

		expect(screen.getByText("second")).toBeTruthy();
		expect(observe).toHaveBeenCalledTimes(2);
		for (const [observed] of observe.mock.calls) {
			expect(observed).toBe(client);
		}
	});

	it("throws outside a provider", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});

		expect(() => render(<ClientReader observe={vi.fn()} />)).toThrow(
			"useRealtimeClient requires a RealtimeProvider",
		);
	});
});

function ClientReader({
	observe,
	label = "client",
}: {
	observe: (client: RealtimeClient) => void;
	label?: string;
}) {
	observe(useRealtimeClient());
	return <span>{label}</span>;
}

function Messages({
	query: currentQuery,
	initialData,
	refreshQuery,
	observe,
}: {
	query: SealedLiveQuery<MessageRow>;
	initialData?: readonly MessageRow[];
	refreshQuery?: () => Promise<SealedLiveQuery<MessageRow>>;
	observe?: (result: UseLiveQueryResult<MessageRow>) => void;
}) {
	const result = useLiveQuery(currentQuery, {
		initialData,
		refreshQuery,
	});
	observe?.(result);
	return (
		<span>
			{result.status}:{result.data?.[0]?.title ?? "none"}
		</span>
	);
}

/** Fake transport only: subscriptions, decoding, and reconciliation are real. */
function wireClient() {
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
	});
	const receive = (message: object) => {
		listeners.get("message")?.({ data: JSON.stringify(message) });
	};
	return {
		client,
		receive,
		baseline: (
			rows = [{ row_key: "a".repeat(64), values: ["1", "before"] }],
		) => {
			receive({ type: "ready" });
			receive({
				type: "subscribed",
				request_id: "1",
				live_id: "1",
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
				rows,
			});
			receive({ type: "baseline_sync_end", ...target, batch_count: 1 });
		},
	};
}

class TestClient<Row> implements RealtimeClient {
	subscribePaginated: RealtimeClient["subscribePaginated"] = () => {
		throw new Error("Test client does not support paginated subscriptions");
	};

	readonly subscriptions: TestSubscription<Row>[] = [];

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
		options: { materialize: false } & AutoRenewOptions<CurrentRow>,
	): AutoRenewingSubscription<RawLiveQuerySubscription<CurrentRow>>;

	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow>,
		options?: MaterializedLiveQueryOptions<CurrentRow>,
	): MaterializedLiveQuerySubscription<CurrentRow>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow>,
		_options: { materialize: false },
	): RawLiveQuerySubscription<CurrentRow>;
	subscribe<CurrentRow>(
		query: SealedLiveQuery<CurrentRow> | AutoRenewOptions<CurrentRow>,
		options?: {
			mode?: "eager" | "on-demand";
			materialize?: boolean;
			sealer?: QuerySealer<CurrentRow>;
			initialData?: readonly CurrentRow[];
		},
	):
		| MaterializedLiveQuerySubscription<CurrentRow>
		| RawLiveQuerySubscription<CurrentRow>
		| OnDemandLiveQuerySubscription<CurrentRow> {
		if (!("capability" in query))
			throw new Error("Test client expects an explicit sealed query");
		if (options?.materialize === false || options?.mode === "on-demand") {
			throw new Error(
				"Test client only supports materialized subscriptions",
			);
		}
		const subscription = new TestSubscription(
			query,
			options?.sealer,
			options?.initialData,
		);
		this.subscriptions.push(
			subscription as unknown as TestSubscription<Row>,
		);
		return subscription;
	}

	latest(): TestSubscription<Row> {
		const subscription = this.subscriptions.at(-1);
		if (!subscription) throw new Error("Expected a subscription");
		return subscription;
	}

	close(): void {}
}

class TestSubscription<Row> implements MaterializedLiveQuerySubscription<Row> {
	getColumns = () => undefined;
	private snapshotListeners = new Set<
		(snapshot: LiveQuerySnapshot<Row>) => void
	>();
	private stateListeners = new Set<(state: LiveQueryState) => void>();
	private updateListeners = new Set<
		(update: RawLiveQueryUpdate<Row>) => void
	>();
	readonly renewals: SealedLiveQuery<Row>[] = [];
	unsubscribed = false;
	private snapshot: LiveQuerySnapshot<Row>;

	private readonly refresh: QueryRefreshController<Row>;

	constructor(
		query: SealedLiveQuery<Row>,
		sealer?: QuerySealer<Row>,
		initialData?: readonly Row[],
	) {
		this.refresh = new QueryRefreshController({
			query,
			refreshQuery: sealer?.seal,
			renewSubscription: (replacement) => this.renew(replacement),
			onRefreshExhausted: (error) =>
				this.publish({
					...this.snapshot,
					status: "error",
					error: Object.assign(new Error(String(error)), {
						code: "QUERY_REFRESH_FAILED",
						retryable: false,
					}),
				}),
			subscription: this,
		});
		this.snapshot = {
			status: "connecting",
			error: undefined,
			data: initialData,
		};
	}

	getState = (): LiveQueryState => {
		const { status, error } = this.snapshot;
		return status === "error"
			? { status, error }
			: { status, error: undefined };
	};

	getSnapshot = (): LiveQuerySnapshot<Row> => this.snapshot;

	onUpdate = (
		listener: (update: RawLiveQueryUpdate<Row>) => void,
	): (() => void) => add(this.updateListeners, listener);

	onStateChange = (listener: (state: LiveQueryState) => void): (() => void) =>
		add(this.stateListeners, listener);

	awaitTxId = vi.fn(
		async (_txid: string, _timeout?: number): Promise<void> =>
			Promise.resolve(),
	);

	awaitRows = vi.fn(
		async (
			_matches: (rows: readonly Row[]) => boolean,
			_timeout?: number,
		): Promise<void> => Promise.resolve(),
	);

	onChange = (
		listener: (snapshot: LiveQuerySnapshot<Row>) => void,
	): (() => void) => add(this.snapshotListeners, listener);

	renew = async (query: SealedLiveQuery<Row>): Promise<void> => {
		this.renewals.push(query);
		this.publish({
			...this.snapshot,
			status: "connecting",
			error: undefined,
		});
	};

	autoRenew = (): (() => void) => {
		this.refresh.start();
		return () => this.refresh.stop();
	};

	unsubscribe = (): void => {
		this.refresh.stop();
		this.unsubscribed = true;
	};

	publish(snapshot: LiveQuerySnapshot<Row>): void {
		this.snapshot = snapshot;
		for (const listener of this.stateListeners) listener(this.getState());
		for (const listener of this.snapshotListeners) listener(snapshot);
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

function query(
	queryId: string,
	secondsFromNow = 3_000,
): SealedLiveQuery<MessageRow> {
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
