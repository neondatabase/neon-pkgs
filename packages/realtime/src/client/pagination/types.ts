import type {
	LiveQueryState,
	QuerySealer,
	RawLiveQuerySubscription,
} from "../types.js";

/** Matching local comparison and application-defined page demand. */
export interface PaginationOrdering<Row, Demand> {
	/** A deterministic total order, including a unique tie-breaker. */
	readonly compare: (a: Row, b: Row) => number;
	/** Continue after the original saved boundary; null requests the first page. */
	readonly createDemand: (options: {
		readonly after: Row | null;
		readonly limit: number;
	}) => Demand;
}

/** A forward-only page loader over one raw on-demand subscription. */
export interface PaginatedLiveQueryOptions<Row, Demand> {
	readonly pageSize: number;
	readonly ordering: PaginationOrdering<Row, Demand>;
	/**
	 * Seal one logical page in nondecreasing ordering.compare order. Return
	 * exactly pageSize original rows unless no later rows remain: a short page
	 * signals the end. Multiple grants must describe disjoint parts of that
	 * same ordered page.
	 */
	readonly sealer: QuerySealer<Row, Demand> & {
		readonly sealSubset: NonNullable<
			QuerySealer<Row, Demand>["sealSubset"]
		>;
	};
}

/** Stable snapshot suitable for useSyncExternalStore and other framework adapters. */
export type PaginatedLiveQuerySnapshot<Row> = LiveQueryState & {
	readonly data: readonly Row[];
	readonly isLoadingNextPage: boolean;
	/** Unknown until a successful page read; false once the end is known. */
	readonly hasNextPage: boolean | undefined;
	/** A failed load preserves the previously loaded range and can be retried. */
	readonly nextPageError: unknown;
};

/** Accumulates one live range; loadNextPage also requests the first page. */
export interface PaginatedLiveQuerySubscription<Row>
	extends Omit<RawLiveQuerySubscription<Row>, "onUpdate"> {
	getSnapshot(): PaginatedLiveQuerySnapshot<Row>;
	onChange(
		listener: (snapshot: PaginatedLiveQuerySnapshot<Row>) => void,
	): () => void;
	/** Concurrent calls share one load. Reset returns the loader to its initial state. */
	loadNextPage(): Promise<void>;
}
