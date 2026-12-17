import type { PostgreSQLParsers } from "../client/postgres/parsers.js";
import type { SealedLiveQuery } from "../client/sealed-query.js";
import type { SealedSubset } from "../client/sealed-subset.js";
import type {
	MaterializedLiveQueryOptions,
	MaterializedLiveQuerySubscription,
	RawLiveQueryOptions,
	RawLiveQuerySubscription,
	RealtimeLogger,
	RealtimeLogLevel,
} from "../client/types.js";
import type { RealtimeWrapper } from "../usage-metadata.js";
import type {
	PreparedLiveQuery,
	RealtimeAdapter,
	RealtimeAdapterSource,
	RealtimeSubsetContext,
	RealtimeSubsetContextFor,
	RealtimeSubsetTypes,
} from "./adapter.js";
import {
	createCapabilityIssuer,
	parseRealtimeSecret,
} from "./capability/index.js";
import { createSubsetCapabilityIssuer } from "./capability/issuer.js";
import { DirectLiveQueryClient } from "./direct-client.js";
import {
	isRawSqlQuery,
	prepareRawSqlQuery,
	type RawSqlQuery,
} from "./raw-sql.js";

export type { SealedLiveQuery } from "../client/sealed-query.js";
export type { SealedSubset } from "../client/sealed-subset.js";
export type {
	PreparedLiveQuery,
	PreparedLiveQueryParameter,
	RealtimeAdapter,
	RealtimeAdapterSource,
	RealtimeSubsetContext,
	RealtimeSubsetContextFor,
	RealtimeSubsetFactory,
	RealtimeSubsetTypes,
} from "./adapter.js";
export type {
	PostgresParameterHelpers,
	TypedRawSqlParameter,
} from "./raw-parameter.js";
export { pgParam } from "./raw-parameter.js";
export type { RawSqlParameter, RawSqlQuery } from "./raw-sql.js";
export { rawSql } from "./raw-sql.js";

type DrizzleQuery<Row> = {
	/** Drizzle stores its inferred result rows on this query marker. */
	readonly _: { readonly result: readonly Row[] };
};

type KyselyQuery<Row> = {
	/** Kysely exposes its inferred result row through this marker. */
	readonly expressionType: Row | undefined;
};

type QueryRow<Query> = Query extends
	| RawSqlQuery<infer Row>
	| DrizzleQuery<infer Row>
	| KyselyQuery<infer Row>
	? Row
	: never;

type SealInput<Query> = { readonly query: Query };
type SealableQuery<Query> = Query | RawSqlQuery<unknown>;
type QuerySource = RealtimeAdapterSource | "raw_sql";

interface PreparedQuery {
	readonly query: PreparedLiveQuery;
	readonly source: QuerySource;
}

type QuerySubsetContext<Types extends RealtimeSubsetTypes, Parent> =
	Parent extends RawSqlQuery<unknown>
		? never
		: RealtimeSubsetTypes extends Types
			? never
			: RealtimeSubsetContextFor<Types, Parent>;

type SubsetCallback<Context, Query> =
	Context extends RealtimeSubsetContext<unknown, infer Builder, infer Fields>
		? (subsetQuery: Builder, fields: Fields) => SealableQuery<Query>
		: never;

type SubsetSource<Context> = [Context] extends [never]
	? unknown
	: Context extends RealtimeSubsetContext<infer Source>
		? {
				/** Typed native relation for the parent's exposed output. */ readonly source: Source;
			}
		: unknown;

/** A captured server-side parent with optional native ORM subset construction. */
export type RealtimeQuery<
	Row,
	Query = RawSqlQuery<unknown>,
	Context = never,
> = {
	/** Seal the captured parent definition with a fresh expiry. */
	seal(): Promise<SealedLiveQuery<Row>>;
	/**
	 * Seal a complete subset SELECT over `__parent`, preserving the parent's
	 * output columns. PostgreSQL placeholders in each query start at `$1`.
	 * The Realtime service validates the subset structure when it is read.
	 * Official ORM adapters also accept a callback receiving a fresh prebound
	 * SELECT builder and, for Drizzle, the parent's exposed native fields.
	 */
	sealSubset(
		query: SealableQuery<Query> | SubsetCallback<Context, Query>,
	): Promise<SealedSubset<Row>>;
} & SubsetSource<Context>;

/**
 * Server-only Realtime capability issuer.
 *
 * @typeParam Query - Query object accepted by the configured adapter.
 */
export interface RealtimeServer<
	Query,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
> {
	/**
	 * Capture an authorized parent definition for repeatable parent and subset
	 * sealing. Keep row authorization in this parent: on-demand subscriptions
	 * receive its complete change stream, including unloaded rows.
	 */
	query<ConcreteQuery extends SealableQuery<Query>>(
		query: ConcreteQuery,
	): RealtimeQuery<
		QueryRow<ConcreteQuery>,
		Query,
		QuerySubsetContext<Types, ConcreteQuery>
	>;
	/**
	 * Encrypt a concrete query as a short-lived sealed query.
	 *
	 * Raw queries produced by {@link rawSql} are always accepted. Other query
	 * objects are prepared by the configured adapter. SQL validation is deferred
	 * to the Realtime proxy when the capability is used.
	 *
	 * @param input - Concrete query to seal.
	 * @returns A JSON-compatible bearer capability with its public fingerprint
	 * and expiry.
	 * @throws If no adapter can prepare the query or capability encryption fails.
	 */
	seal<ConcreteQuery extends SealableQuery<Query>>(
		input: SealInput<ConcreteQuery>,
	): Promise<SealedLiveQuery<QueryRow<ConcreteQuery>>>;
}

/**
 * Server-only SDK with trusted direct-query subscriptions.
 *
 * Each subscription prepares and encrypts its query locally, then uses a
 * shared low-level client and refreshes its capability automatically. It
 * retains its rows while connecting through retryable outages and
 * transparently replaces an expired subscription after connectivity returns.
 *
 * @typeParam Query - Query object accepted by the configured adapter.
 */
export interface RealtimeDirectServer<
	Query,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
> extends RealtimeServer<Query, Types> {
	/**
	 * Subscribe to a query and retain its current materialized rows.
	 *
	 * @param query - Concrete raw SQL or adapter-native query.
	 * @param options - Materialization and optional preloaded-row settings.
	 * @returns An independently disposable subscription after its initial
	 * capability has been minted locally.
	 * @throws If the query is invalid or the direct client has been closed.
	 */
	subscribe<ConcreteQuery extends SealableQuery<Query>>(
		query: ConcreteQuery,
		options?: Omit<
			MaterializedLiveQueryOptions<QueryRow<ConcreteQuery>>,
			"sealer"
		>,
	): Promise<MaterializedLiveQuerySubscription<QueryRow<ConcreteQuery>>>;
	/**
	 * Subscribe to complete rows and atomic change batches without retaining rows.
	 *
	 * @param query - Concrete raw SQL or adapter-native query.
	 * @param options - Set `materialize` to `false` to consume raw events.
	 * @returns An independently disposable raw subscription after its initial
	 * capability has been minted locally.
	 * @throws If the query is invalid or the direct client has been closed.
	 */
	subscribe<ConcreteQuery extends SealableQuery<Query>>(
		query: ConcreteQuery,
		options: Omit<RawLiveQueryOptions<QueryRow<ConcreteQuery>>, "sealer">,
	): Promise<RawLiveQuerySubscription<QueryRow<ConcreteQuery>>>;
	/** Permanently close every direct subscription and the shared WebSocket. */
	close(): void;
}

/**
 * Configuration for a server-only Realtime capability issuer.
 *
 * @typeParam Query - Query object accepted by the optional adapter.
 */
export interface RealtimeServerOptions<
	Query,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
> {
	/** Opaque server-only credential issued by Realtime. */
	readonly secret: string;
	/**
	 * Include full database error details in subscription errors.
	 *
	 * Enable this only in development. Detailed errors can expose schema names,
	 * table names, column names, and other database structure to clients.
	 * @defaultValue false
	 */
	readonly debugMode?: boolean;
	/**
	 * PostgreSQL database for this SDK instance.
	 *
	 * It is embedded in every query capability. The first capability accepted
	 * on a WebSocket binds that connection to this database.
	 */
	readonly db: string;
	/** Adapter for ORM-native queries; omit when sealing only raw SQL. */
	readonly adapter?: RealtimeAdapter<Query, Types>;
}

/** Configuration that enables trusted direct-query subscriptions. */
export interface RealtimeDirectServerOptions<
	Query,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
> extends RealtimeServerOptions<Query, Types> {
	/** Optional integration identity for direct-subscription usage telemetry. */
	readonly wrapper?: RealtimeWrapper;
	/**
	 * Realtime endpoint URL, the same value `createRealtimeClient()` takes.
	 * Supplying it adds `subscribe()` and `close()` to the returned SDK.
	 */
	readonly url: string;
	/** PostgreSQL result-parser overrides for trusted direct subscriptions. */
	readonly parsers?: PostgreSQLParsers;
	/** Minimum diagnostic level for the internal direct-subscription client. */
	readonly logLevel?: RealtimeLogLevel;
	/** Structured diagnostic sink for the internal direct-subscription client. */
	readonly logger?: RealtimeLogger;
}

/**
 * Create a server-only Realtime SDK.
 *
 * `seal()` performs local encryption and no network requests. Supplying a
 * WebSocket `url` additionally enables trusted direct subscriptions that mint
 * and refresh their own capabilities. Keep the project secret out of browser
 * bundles.
 *
 * @typeParam Query - Query object accepted by the configured adapter.
 * @param options - Server-only secret, database name, and optional query
 * adapter.
 * @returns A reusable capability issuer, extended with direct subscriptions
 * when `url` is present.
 * @throws If the secret or database name is invalid.
 */
export function createRealtime<
	Query = RawSqlQuery<unknown>,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
>(
	options: RealtimeDirectServerOptions<Query, Types>,
): RealtimeDirectServer<Query, Types>;
export function createRealtime<
	Query = RawSqlQuery<unknown>,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
>(options: RealtimeServerOptions<Query, Types>): RealtimeServer<Query, Types>;
export function createRealtime<
	Query = RawSqlQuery<unknown>,
	Types extends RealtimeSubsetTypes = RealtimeSubsetTypes,
>(
	options:
		| RealtimeServerOptions<Query, Types>
		| RealtimeDirectServerOptions<Query, Types>,
): RealtimeServer<Query, Types> | RealtimeDirectServer<Query, Types> {
	const adapter = options.adapter;
	validateDatabaseName(options.db);
	const secret = parseRealtimeSecret(options.secret);
	const issueCapability = createCapabilityIssuer(
		secret,
		options.db,
		options.debugMode === true ? "full" : "safe",
	);
	const issueSubset = createSubsetCapabilityIssuer(
		secret,
		options.db,
		options.debugMode === true ? "full" : "safe",
	);
	const prepare = <ConcreteQuery extends SealableQuery<Query>>(
		query: ConcreteQuery,
	): PreparedQuery => {
		if (isRawSqlQuery(query)) {
			return {
				query: snapshotPreparedQuery(prepareRawSqlQuery(query)),
				source: "raw_sql",
			};
		}
		return {
			query: snapshotPreparedQuery(
				prepareWithConfiguredAdapter(query as Query, adapter),
			),
			source: normalizeAdapterSource(adapter?.querySource),
		};
	};
	const sealPrepared = async <Row>(
		prepared: PreparedQuery,
	): Promise<SealedLiveQuery<Row>> =>
		Object.freeze(await issueCapability(prepared.query, prepared.source));
	const seal = async <ConcreteQuery extends SealableQuery<Query>>(
		input: SealInput<ConcreteQuery>,
	): Promise<SealedLiveQuery<QueryRow<ConcreteQuery>>> =>
		sealPrepared<QueryRow<ConcreteQuery>>(prepare(input.query));
	const query = <ConcreteQuery extends SealableQuery<Query>>(
		definition: ConcreteQuery,
	): RealtimeQuery<
		QueryRow<ConcreteQuery>,
		Query,
		QuerySubsetContext<Types, ConcreteQuery>
	> => {
		const parent = prepare(definition);
		const context = isRawSqlQuery(definition)
			? undefined
			: adapter?.subsets?.create(definition as Query);
		const handle = {
			seal: () => sealPrepared<QueryRow<ConcreteQuery>>(parent),
			sealSubset: async (
				definition:
					| SealableQuery<Query>
					| SubsetCallback<RealtimeSubsetContext, Query>,
			) => {
				let concrete: SealableQuery<Query>;
				if (typeof definition === "function") {
					if (context === undefined) {
						throw new Error(
							"This query adapter does not provide subset callback builders",
						);
					}
					const callback = definition as SubsetCallback<
						RealtimeSubsetContext,
						Query
					>;
					concrete = callback(context.createQuery(), context.fields);
				} else {
					concrete = definition;
				}
				const subset = prepare(concrete);
				return Object.freeze(
					await issueSubset(
						parent.query,
						subset.query,
						subset.source,
					),
				);
			},
		};
		return Object.freeze(
			context === undefined
				? handle
				: { ...handle, source: context.source },
		) as RealtimeQuery<
			QueryRow<ConcreteQuery>,
			Query,
			QuerySubsetContext<Types, ConcreteQuery>
		>;
	};

	if (!("url" in options)) return Object.freeze({ seal, query });

	const directClient = new DirectLiveQueryClient({
		url: options.url,
		wrapper: options.wrapper,
		parsers: options.parsers,
		logLevel: options.logLevel,
		logger: options.logger,
	});
	const subscribe = async <ConcreteQuery extends SealableQuery<Query>>(
		query: ConcreteQuery,
		subscriptionOptions?:
			| MaterializedLiveQueryOptions<QueryRow<ConcreteQuery>>
			| RawLiveQueryOptions<QueryRow<ConcreteQuery>>,
	): Promise<
		| MaterializedLiveQuerySubscription<QueryRow<ConcreteQuery>>
		| RawLiveQuerySubscription<QueryRow<ConcreteQuery>>
	> => {
		directClient.assertOpen();
		const prepared = prepare(query);
		const sealedQuery =
			await sealPrepared<QueryRow<ConcreteQuery>>(prepared);
		return directClient.subscribe(sealedQuery, subscriptionOptions, () =>
			sealPrepared<QueryRow<ConcreteQuery>>(prepared),
		);
	};

	return Object.freeze({
		seal,
		query,
		subscribe,
		close: () => directClient.close(),
	});
}

function normalizeAdapterSource(source: unknown): RealtimeAdapterSource {
	return source === "drizzle" || source === "kysely" || source === "custom"
		? source
		: "custom";
}

function snapshotPreparedQuery(query: PreparedLiveQuery): PreparedLiveQuery {
	return Object.freeze({
		sql: query.sql,
		parameters: Object.freeze(
			query.parameters.map((parameter) =>
				Object.freeze({ ...parameter }),
			),
		),
	});
}

function validateDatabaseName(database: string): void {
	const bytes = new TextEncoder().encode(database);
	if (bytes.length === 0 || bytes.length > 63 || database.includes("\0")) {
		throw new Error("Invalid Realtime database name");
	}
}

function prepareWithConfiguredAdapter<Query, Types extends RealtimeSubsetTypes>(
	query: Query,
	adapter: RealtimeAdapter<Query, Types> | undefined,
) {
	if (adapter === undefined) {
		throw new Error(
			"Realtime requires an adapter for queries not created with rawSql()",
		);
	}
	return adapter.prepare(query);
}
