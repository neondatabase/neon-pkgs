import {
	defineParsers,
	type PostgreSQLParsers,
	pgTypeOids,
} from "@neon/realtime/client";

/**
 * PostgreSQL-compatible value representations for TanStack DB collections.
 *
 * Preserves int8 precision as bigint and keeps decimal and temporal text intact.
 * Apply this preset when constructing the client passed to the collection.
 * PostgreSQL ordering still depends on column types and collations; decimal
 * strings and custom parsers require compatible application comparisons.
 */
export const tanstackParsers: PostgreSQLParsers = defineParsers({
	[pgTypeOids.int8]: (value) => BigInt(value),
	[pgTypeOids.date]: (value) => value,
	[pgTypeOids.timestamp]: (value) => value,
	[pgTypeOids.timestamptz]: (value) => value,
});
