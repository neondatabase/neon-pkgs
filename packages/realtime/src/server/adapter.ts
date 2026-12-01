/** One PostgreSQL text-format Bind parameter in a prepared live query. */
export interface PreparedLiveQueryParameter {
	/** PostgreSQL type OID hint, or `0` to request SQL-context inference. */
	readonly typeOid: number;
	/** PostgreSQL text-format value, or `null` for SQL `NULL`. */
	readonly value: string | null;
}

/** Adapter-independent query encrypted into a live-query capability. */
export interface PreparedLiveQuery {
	/** Parameterized SQL. Adapters must never interpolate runtime values here. */
	readonly sql: string;
	/** PostgreSQL text-format Bind values and type hints in placeholder order. */
	readonly parameters: readonly PreparedLiveQueryParameter[];
}

/** Bounded query-builder family recorded in encrypted capabilities. */
export type RealtimeAdapterSource = "drizzle" | "kysely" | "custom";

/** Native ORM construction context for a subset SELECT over the parent output. */
export interface RealtimeSubsetContext<
	Source = unknown,
	Query = unknown,
	Fields = unknown,
> {
	readonly source: Source;
	readonly fields: Fields;
	/** Return a fresh SELECT builder for each subset callback. */
	createQuery(): Query;
}

/**
 * Adapter type family that derives a subset context from a concrete parent.
 * Adapter authors specialize `context` using `this["parent"]` so selected
 * columns and their native ORM value types survive through a query handle.
 */
export interface RealtimeSubsetTypes {
	readonly parent: unknown;
	readonly context: RealtimeSubsetContext;
}

/** Apply an adapter's subset type family to one concrete parent query. */
export type RealtimeSubsetContextFor<
	Types extends RealtimeSubsetTypes,
	Parent,
> = (Types & { readonly parent: Parent })["context"];

/** Optional native subset construction, independent of query preparation. */
export interface RealtimeSubsetFactory<
	Query,
	Types extends RealtimeSubsetTypes,
> {
	/** @internal Type-only family marker; adapters do not need a runtime value. */
	readonly types?: Types;
	create<Parent extends Query>(
		parent: Parent,
	): RealtimeSubsetContextFor<Types, Parent>;
}

/**
 * Converts an ORM-native query into the prepared live-query representation.
 *
 * @typeParam Query - Query object accepted by the adapter.
 */
export interface RealtimeAdapter<
	Query,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
> {
	/** Native parent sources and subset callback builders, when supported. */
	readonly subsets?: RealtimeSubsetFactory<Query, Types>;
	/**
	 * Query-builder family used for aggregate Realtime usage metrics. Official
	 * adapters set this automatically; custom adapters may omit it.
	 */
	readonly querySource?: RealtimeAdapterSource;
	/**
	 * Convert an adapter-native query into parameterized SQL and text-format
	 * parameter values. Adapters may supply PostgreSQL type OID hints; `0`
	 * requests inference. The proxy supplies result types.
	 *
	 * @param query - Concrete, fully bound query to prepare.
	 */
	prepare(query: Query): PreparedLiveQuery;
}

/**
 * Encode an already unambiguous scalar as a PostgreSQL text-format parameter.
 *
 * This low-level helper is intended for adapter authors. Application code
 * using raw SQL should prefer {@link pgParam} for ambiguous PostgreSQL types.
 *
 * @param value - Scalar value, or `null` for SQL `NULL`.
 * @param typeOid - PostgreSQL type OID hint, or `0` for SQL-context inference.
 * @returns An immutable prepared parameter.
 */
export function encodeTextParameter(
	value: string | number | boolean | bigint | null,
	typeOid = 0,
): PreparedLiveQueryParameter {
	return Object.freeze({
		typeOid,
		value: value === null ? null : String(value),
	});
}
