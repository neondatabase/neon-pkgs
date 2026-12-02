import type {
	PaginationColumn,
	PaginationDemand,
	PaginationValue,
} from "../../pagination/demand.js";
import { paginationColumns, paginationValue } from "../../pagination/demand.js";
import type { NoInferCompat } from "../no-infer.js";
import type { PaginationOrdering } from "./types.js";

/**
 * Compare booleans, integer numbers and C-collated text in PostgreSQL order.
 * The fields must include a unique tie-breaker and retain default row decoding.
 */
export function createPaginationOrdering<Row>(
	columns: readonly PaginationColumn<
		NoInferCompat<Extract<keyof Row, string>>
	>[],
): PaginationOrdering<Row, PaginationDemand>;
/** Infer required output fields when the enclosing subscription is still inferring its row. */
export function createPaginationOrdering<Column extends string>(
	columns: readonly PaginationColumn<Column>[],
): PaginationOrdering<Record<Column, unknown>, PaginationDemand>;
export function createPaginationOrdering<Row>(
	columns: readonly PaginationColumn<string>[],
): PaginationOrdering<Row, PaginationDemand> {
	const ordering = paginationColumns(columns);
	const values = (row: Row): PaginationValue[] =>
		ordering.map(({ column }) => {
			const value = (row as Record<string, unknown>)[column];
			paginationValue(value);
			return value;
		});
	return {
		compare(a, b) {
			const left = values(a);
			const right = values(b);
			for (let index = 0; index < ordering.length; index++) {
				const { direction, nulls } = ordering[index];
				const x = left[index];
				const y = right[index];
				if (x === y) continue;
				if (x === null) return nulls === "first" ? -1 : 1;
				if (y === null) return nulls === "first" ? 1 : -1;
				if (typeof x !== typeof y)
					throw new Error(
						"Pagination ordering values must have matching types",
					);
				const compared =
					typeof x === "string" && typeof y === "string"
						? compareText(x, y)
						: x < y
							? -1
							: 1;
				return direction === "desc" ? -compared : compared;
			}
			return 0;
		},
		createDemand({ after, limit }) {
			if (!Number.isSafeInteger(limit) || limit <= 0)
				throw new Error(
					"Pagination limit must be a positive safe integer",
				);
			return {
				version: 1,
				ordering,
				after: after === null ? null : values(after),
				limit,
			};
		},
	};
}

/** UTF-8 byte order is Unicode code-point order for well-formed text. */
function compareText(a: string, b: string): number {
	let left = 0;
	let right = 0;
	while (left < a.length && right < b.length) {
		const x = a.codePointAt(left) ?? 0;
		const y = b.codePointAt(right) ?? 0;
		if (x !== y) return x < y ? -1 : 1;
		left += x > 0xffff ? 2 : 1;
		right += y > 0xffff ? 2 : 1;
	}
	return left < a.length ? 1 : right < b.length ? -1 : 0;
}
