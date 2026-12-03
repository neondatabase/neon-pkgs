import type { FullQueryResults } from "@neondatabase/serverless";
import { sqlTypes } from "./connection.js";

export const SQL_DEFAULT_MAX_ROWS = 100;
export const SQL_MAX_ROWS_LIMIT = 10_000;

export type Row = Record<string, unknown>;

/** A statement's result as queried with `unparsedTypes`: text values, one array per row. */
export type UnparsedResult = FullQueryResults<true>;

export interface StatementRows {
	rows: Row[];
	totalRowCount: number;
	truncated: boolean;
	note?: string;
}

/**
 * The first `limit` rows as objects keyed by column name, each value parsed with
 * `sqlTypes`, built the way the driver builds them.
 */
export const parseRows = (
	result: UnparsedResult,
	limit = result.rows.length,
): Row[] => {
	const columns = result.fields.map((field) => ({
		name: field.name,
		parse: sqlTypes.getTypeParser(field.dataTypeID),
	}));
	return result.rows.slice(0, limit).map((values) =>
		Object.fromEntries(
			columns.map(({ name, parse }, index) => {
				const value = values[index];
				return [name, value === null ? null : parse(value)];
			}),
		),
	);
};

// Whether a rerun is safe can't be read from the result: a data-modifying CTE
// or a function call with side effects still reports a SELECT command tag.
const truncationNote = (maxRows: number, totalRowCount: number): string => {
	const shown = `Showing the first ${maxRows} of ${totalRowCount} rows.`;
	const rerun =
		"The SQL already ran, so if it changed data, running it again repeats the change.";
	if (maxRows < SQL_MAX_ROWS_LIMIT) {
		return `${shown} To see more, raise \`max_rows\` or narrow the query with WHERE or LIMIT. ${rerun}`;
	}
	return `${shown} That is the maximum this tool returns. To see the rest, narrow the query with WHERE or LIMIT. ${rerun}`;
};

export const capRows = (
	result: UnparsedResult,
	maxRows: number,
): StatementRows => {
	const totalRowCount = result.rows.length;
	const truncated = totalRowCount > maxRows;
	return {
		rows: parseRows(result, maxRows),
		totalRowCount,
		truncated,
		...(truncated && { note: truncationNote(maxRows, totalRowCount) }),
	};
};
