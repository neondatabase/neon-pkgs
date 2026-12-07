/**
 * Seal application-defined PostgreSQL live queries on an application backend.
 *
 * @module Backend
 */

export type { SealedSubset } from "./client/sealed-subset.js";
export type {
	NonEmptyArray,
	QuerySealingRequest,
	QuerySealingResponse,
} from "./client/sealing.js";
export type {
	PaginationColumn,
	PaginationDemand,
	PaginationValue,
} from "./pagination/demand.js";
export { encodeTextParameter } from "./server/adapter.js";
export type { PaginationSubsetSealer } from "./server/pagination-sealer.js";
export { createPaginationSubsetSealer } from "./server/pagination-sealer.js";
export type {
	QueryHandler,
	QuerySubsetSealer,
} from "./server/query-handler.js";
export {
	createQueryHandler,
	QueryRequestError,
} from "./server/query-handler.js";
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
	RealtimeSubsetContext,
	RealtimeSubsetContextFor,
	RealtimeSubsetFactory,
	RealtimeSubsetTypes,
	SealedLiveQuery,
	TypedRawSqlParameter,
} from "./server/realtime.js";
export {
	createRealtime,
	pgParam,
	rawSql,
} from "./server/realtime.js";

export type { RealtimeWrapper } from "./usage-metadata.js";
