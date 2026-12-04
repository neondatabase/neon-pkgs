import { types } from "@neondatabase/serverless";
import { describe, expect, test } from "vitest";
import { capRows, SQL_MAX_ROWS_LIMIT, type UnparsedResult } from "./rows.js";

const column = (name: string, dataTypeID: number) => ({
	name,
	tableID: 0,
	columnID: 0,
	dataTypeID,
	dataTypeSize: -1,
	dataTypeModifier: -1,
	format: "text",
});

const result = (
	fields: UnparsedResult["fields"],
	rows: (string | null)[][],
): UnparsedResult => ({
	command: "SELECT",
	rowCount: rows.length,
	rowAsArray: true,
	fields,
	rows,
});

const numbers = (count: number) =>
	result(
		[column("n", types.builtins.INT4)],
		Array.from({ length: count }, (_, index) => [String(index)]),
	);

const rows = (count: number) =>
	Array.from({ length: count }, (_, index) => ({ n: index }));

describe("capRows", () => {
	test("keeps every row and reports no truncation when the rows fit", () => {
		expect(capRows(numbers(2), 2)).toEqual({
			rows: rows(2),
			totalRowCount: 2,
			truncated: false,
		});
	});

	test("cuts to max_rows and says how to see more", () => {
		const capped = capRows(numbers(5), 2);
		expect(capped.rows).toEqual(rows(2));
		expect(capped.totalRowCount).toBe(5);
		expect(capped.truncated).toBe(true);
		expect(capped.note).toBe(
			"Showing the first 2 of 5 rows. To see more, raise `max_rows` or narrow the query with WHERE or LIMIT. The SQL already ran, so if it changed data, running it again repeats the change.",
		);
	});

	test("at the ceiling, tells the caller to narrow the query instead", () => {
		const capped = capRows(
			numbers(SQL_MAX_ROWS_LIMIT + 1),
			SQL_MAX_ROWS_LIMIT,
		);
		expect(capped.note).toBe(
			`Showing the first ${SQL_MAX_ROWS_LIMIT} of ${SQL_MAX_ROWS_LIMIT + 1} rows. That is the maximum this tool returns. To see the rest, narrow the query with WHERE or LIMIT. The SQL already ran, so if it changed data, running it again repeats the change.`,
		);
	});

	test("parses only the rows it keeps", () => {
		const documents = result(
			[column("doc", types.builtins.JSONB)],
			[['{"a": 1}'], [null], ["not json"]],
		);
		expect(capRows(documents, 2)).toMatchObject({
			rows: [{ doc: { a: 1 } }, { doc: null }],
			totalRowCount: 3,
			truncated: true,
		});
	});
});
