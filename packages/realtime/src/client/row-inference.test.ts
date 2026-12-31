import { expectTypeOf, it } from "vitest";
import type { RawSqlQuery, RealtimeDirectServer } from "../server/realtime.js";
import { rawSql } from "../server/realtime.js";
import { createPaginationOrdering } from "./pagination/ordering.js";
import type { PaginatedLiveQuerySubscription } from "./pagination/types.js";
import { QueryRefreshController } from "./query-refresh.js";
import type { SealedLiveQuery } from "./sealed-query.js";
import type { SealedSubset } from "./sealed-subset.js";
import type {
	MaterializedLiveQuerySubscription,
	OnDemandLiveQueryChange,
	OnDemandLiveQuerySubscription,
	RawLiveQueryOptions,
	RawLiveQuerySubscription,
	RealtimeClient,
	SubsetReadResult,
} from "./types.js";

it("keeps on-demand rows, updates and subset reads tied to their parent", () => {
	function check(
		client: RealtimeClient,
		query: SealedLiveQuery<TimestampRow>,
		subset: SealedSubset<TimestampRow>,
		other: SealedSubset<{ id: number }>,
	) {
		const demand = client.subscribe(query, { mode: "on-demand" });
		expectTypeOf(demand).toEqualTypeOf<
			OnDemandLiveQuerySubscription<TimestampRow>
		>();
		expectTypeOf(
			client.subscribe(query, { mode: "on-demand", materialize: false }),
		).toEqualTypeOf<OnDemandLiveQuerySubscription<TimestampRow>>();
		expectTypeOf(demand.readSubset(subset)).resolves.toEqualTypeOf<
			SubsetReadResult<TimestampRow>
		>();
		demand.onUpdate((update) => {
			expectTypeOf(update.type).toEqualTypeOf<"changes" | "reset">();
			if (update.type === "reset") return;
			expectTypeOf(update.changes).toEqualTypeOf<
				readonly OnDemandLiveQueryChange<TimestampRow>[]
			>();
			for (const change of update.changes) {
				if (change.type === "upsert")
					expectTypeOf(change.row.created_at).toEqualTypeOf<Date>();
			}
		});
		expectTypeOf(
			QueryRefreshController.forSubscription(demand),
		).toEqualTypeOf<QueryRefreshController<TimestampRow> | undefined>();
		// @ts-expect-error On-demand does not expose materialized data.
		demand.getSnapshot();
		// @ts-expect-error A subset cannot erase columns from its parent's row.
		demand.readSubset(other);
		// @ts-expect-error On-demand does not support SDK materialization.
		client.subscribe(query, { mode: "on-demand", materialize: true });
		// @ts-expect-error On-demand does not accept initial data.
		client.subscribe(query, { mode: "on-demand", initialData: [] });
		// @ts-expect-error Progressive mode is outside this contract.
		client.subscribe(query, { mode: "progressive" });
		// @ts-expect-error Renewal is exposed only with a parent sealer.
		demand.autoRenew();
		client
			.subscribe(query, {
				mode: "on-demand",
				sealer: { seal: async () => query },
			})
			.autoRenew();
	}
	expectTypeOf(check).toBeFunction();
});

interface TimestampRow {
	id: number;
	created_at: Date;
}

it("infers initially sealed subscriptions from sealer.seal without widening from initial data", () => {
	function check(
		client: RealtimeClient,
		query: SealedLiveQuery<TimestampRow>,
		subset: SealedSubset<TimestampRow>,
	) {
		const sealer = { seal: async () => query };
		const materialized = client.subscribe({ sealer });
		expectTypeOf(materialized.getSnapshot().data).toEqualTypeOf<
			readonly TimestampRow[] | undefined
		>();
		materialized.autoRenew();
		client.subscribe({
			sealer,
			initialData: [{ id: 1, created_at: new Date() }],
		});
		const raw = client.subscribe({ sealer, materialize: false });
		expectTypeOf(raw).toMatchTypeOf<
			RawLiveQuerySubscription<TimestampRow>
		>();
		raw.autoRenew();
		// @ts-expect-error Raw subscriptions have no materialized snapshot.
		raw.getSnapshot();
		const demand = client.subscribe({ sealer, mode: "on-demand" });
		expectTypeOf(demand).toMatchTypeOf<
			OnDemandLiveQuerySubscription<TimestampRow>
		>();
		demand.readSubset(subset);
		demand.autoRenew();
		// @ts-expect-error The seal callback is required without an initial query.
		client.subscribe({ sealer: {} });
		client.subscribe({
			// @ts-expect-error Subset sealing cannot substitute for parent sealing.
			mode: "on-demand",
			sealer: { sealSubset: async () => [subset] },
		});
		// @ts-expect-error Initial data cannot erase the projected timestamp.
		client.subscribe({ sealer, initialData: [{ id: 1 }] });
		// @ts-expect-error On-demand does not allow materialization.
		client.subscribe({ sealer, mode: "on-demand", materialize: true });
		// @ts-expect-error On-demand does not allow initial data.
		client.subscribe({ sealer, mode: "on-demand", initialData: [] });
	}
	expectTypeOf(check).toBeFunction();
});

it("infers subscription rows from the query, not initial data", () => {
	// Type-checked during build; never subscribe or open a socket here.
	function check(
		client: RealtimeClient,
		query: SealedLiveQuery<TimestampRow>,
		initialData: TimestampRow[],
		unknownRows: unknown[],
		broadRows: { id: number; created_at: Date | string }[],
	) {
		expectTypeOf(client.subscribe(query, { initialData })).toEqualTypeOf<
			MaterializedLiveQuerySubscription<TimestampRow>
		>();
		expectTypeOf(client.subscribe(query)).toEqualTypeOf<
			MaterializedLiveQuerySubscription<TimestampRow>
		>();
		expectTypeOf(
			client.subscribe(query, { materialize: false }),
		).toEqualTypeOf<RawLiveQuerySubscription<TimestampRow>>();
		// @ts-expect-error Missing columns cannot weaken the query's inferred row.
		client.subscribe(query, { initialData: [{ id: 1 }] });
		// @ts-expect-error Unknown initial rows cannot erase the query's row type.
		client.subscribe(query, { initialData: unknownRows });
		// @ts-expect-error Date|string cannot widen the query's Date column.
		client.subscribe(query, { initialData: broadRows });
		client.subscribe(query, {
			// @ts-expect-error Initial data must contain decoded Date values.
			initialData: [{ id: 1, created_at: "2026-10-15" }],
		});
	}
	expectTypeOf(check).toBeFunction();
});

it("keeps direct subscription initial data tied to its SQL query", () => {
	function check(
		direct: RealtimeDirectServer<RawSqlQuery<unknown>>,
		initialData: TimestampRow[],
	) {
		const query = rawSql<TimestampRow>("select id, created_at from items");
		expectTypeOf(
			direct.subscribe(query, { initialData }),
		).resolves.toEqualTypeOf<
			MaterializedLiveQuerySubscription<TimestampRow>
		>();
		// @ts-expect-error Initial data cannot remove columns from the query's row.
		direct.subscribe(query, { initialData: [{ id: 1 }] });
	}
	expectTypeOf(check).toBeFunction();
});

it("does not infer weaker query types from refresh callbacks", () => {
	function check(
		query: SealedLiveQuery<TimestampRow>,
		weakerQuery: SealedLiveQuery<{ id: number }>,
	) {
		const controller = new QueryRefreshController({
			query,
			refreshQuery: async () => query,
			renewSubscription: async (replacement) => {
				expectTypeOf(replacement).toEqualTypeOf<
					SealedLiveQuery<TimestampRow>
				>();
			},
			onRefreshExhausted: () => undefined,
		});
		expectTypeOf(controller.currentQuery()).toEqualTypeOf<
			SealedLiveQuery<TimestampRow>
		>();
		new QueryRefreshController({
			query,
			// @ts-expect-error Refresh cannot erase a column from the initial query.
			refreshQuery: async () => weakerQuery,
			renewSubscription: async () => undefined,
			onRefreshExhausted: () => undefined,
		});
	}
	expectTypeOf(check).toBeFunction();
});

it("only exposes automatic renewal with a correctly typed sealing callback", () => {
	function check(
		client: RealtimeClient,
		query: SealedLiveQuery<TimestampRow>,
		weakerQuery: SealedLiveQuery<{ id: number }>,
	) {
		client
			.subscribe(query, { sealer: { seal: async () => query } })
			.autoRenew();
		client
			.subscribe(query, {
				materialize: false,
				sealer: { seal: async () => query },
			})
			.autoRenew();
		const rawOptions: RawLiveQueryOptions = { materialize: false };
		client.subscribe(query, rawOptions);
		// @ts-expect-error Automatic renewal requires a sealing callback.
		client.subscribe(query).autoRenew();
		// @ts-expect-error A sealing callback cannot remove a projected field.
		client.subscribe(query, { sealer: { seal: async () => weakerQuery } });
	}
	expectTypeOf(check).toBeFunction();
});

it("infers paginated rows and demand independently and exposes renewal only with a parent sealer", () => {
	function check(
		client: RealtimeClient,
		query: SealedLiveQuery<TimestampRow>,
		subset: SealedSubset<TimestampRow>,
	) {
		const paginated = client.subscribePaginated(query, {
			pageSize: 50,
			ordering: {
				compare: (a, b) => {
					expectTypeOf(a).toEqualTypeOf<TimestampRow>();
					return a.id - b.id;
				},
				createDemand: ({ after, limit }) => ({
					afterId: after?.id ?? null,
					limit,
				}),
			},
			sealer: {
				sealSubset: async ({ demand }) => {
					expectTypeOf(demand).toEqualTypeOf<{
						afterId: number | null;
						limit: number;
					}>();
					return [subset];
				},
			},
		});
		expectTypeOf(paginated).toEqualTypeOf<
			PaginatedLiveQuerySubscription<TimestampRow>
		>();
		expectTypeOf(
			QueryRefreshController.forSubscription(paginated),
		).toEqualTypeOf<QueryRefreshController<TimestampRow> | undefined>();
		expectTypeOf(paginated.getSnapshot().data).toEqualTypeOf<
			readonly TimestampRow[]
		>();
		// @ts-expect-error Parent renewal is not configured.
		paginated.autoRenew();
		client
			.subscribePaginated(query, {
				pageSize: 50,
				ordering: {
					compare: (a, b) => a.id - b.id,
					createDemand: ({ after }) => after?.id,
				},
				sealer: {
					seal: async () => query,
					sealSubset: async () => [subset],
				},
			})
			.autoRenew();
	}
	expectTypeOf(check).toBeFunction();
});

// A nested generic factory must take Row from the sealed parent, not its column strings.
function declarativeColumns(
	client: RealtimeClient,
	query: SealedLiveQuery<{ id: number; priority: number }>,
) {
	const sealer = {
		sealSubset: async () =>
			[{}] as unknown as import("./sealing.js").NonEmptyArray<
				import("./sealed-subset.js").SealedSubset<{
					id: number;
					priority: number;
				}>
			>,
	};
	const initialSealer = { ...sealer, seal: async () => query };
	const automaticallySealed = client.subscribePaginated({
		pageSize: 5,
		ordering: createPaginationOrdering([
			{ column: "priority" },
			{ column: "id" },
		]),
		sealer: initialSealer,
	});
	automaticallySealed.autoRenew();
	expectTypeOf(automaticallySealed.getSnapshot().data).toEqualTypeOf<
		readonly { id: number; priority: number }[]
	>();
	client.subscribePaginated({
		sealer: initialSealer,
		pageSize: 5,
		// @ts-expect-error Column names are inferred from sealer.seal's row type.
		ordering: createPaginationOrdering([{ column: "missing" }]),
	});
	client.subscribePaginated(query, {
		pageSize: 5,
		ordering: createPaginationOrdering([
			{ column: "priority" },
			{ column: "id" },
		]),
		sealer,
	});
	client.subscribePaginated(query, {
		pageSize: 5,
		// @ts-expect-error Column is not an exposed parent field.
		ordering: createPaginationOrdering([{ column: "missing" }]),
		sealer,
	});
	// @ts-expect-error An explicit Row also rejects an unknown output.
	createPaginationOrdering<{ id: number }>([{ column: "missing" }]);
}
void declarativeColumns;
