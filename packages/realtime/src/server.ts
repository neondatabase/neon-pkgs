/**
 * Seal application-defined PostgreSQL live queries on an application backend.
 *
 * @module Backend
 */

export type { SealedSubset } from "./client/sealed-subset.js";
export { encodeTextParameter } from "./server/adapter.js";
export { isTypedRawSqlParameter } from "./server/raw-parameter.js";
export type {
	PostgresParameterHelpers,
	PreparedLiveQuery,
	PreparedLiveQueryParameter,
	RawSqlParameter,
	RawSqlQuery,
	RealtimeAdapter,
	RealtimeAdapterSource,
	RealtimeDirectServer,
	RealtimeDirectServerOptions,
	RealtimeQuery,
	RealtimeServer,
	RealtimeServerOptions,
	SealedLiveQuery,
	TypedRawSqlParameter,
} from "./server/realtime.js";
export {
	createRealtime,
	pgParam,
	rawSql,
} from "./server/realtime.js";
