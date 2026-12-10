import type {
	PaginationColumn,
	PaginationDemand,
	PaginationType,
	PaginationValue,
} from "../../pagination/demand.js";
import {
	paginationColumns,
	paginationTypedValue,
	paginationTypeOids,
	paginationValue,
} from "../../pagination/demand.js";
import type { NoInferCompat } from "../no-infer.js";
import type { PostgreSQLParserRegistry } from "../postgres/parsers.js";
import type { LiveQueryColumn } from "../types.js";
import type { PaginationOrdering } from "./types.js";

/**
 * Compare booleans, integer numbers, UUIDs and C-collated text in PostgreSQL order.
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
	const columnsSnapshot = paginationColumns(columns);
	const result = makeOrdering<Row>(columnsSnapshot);
	declarations.set(result, columnsSnapshot);
	return result;
}

const declarations = new WeakMap<object, readonly PaginationColumn[]>();

/** Internal: bind a declaration independently for each parent admission. Custom callbacks pass through. */
export function bindPaginationOrdering<Row, Demand>(
	ordering: PaginationOrdering<Row, Demand>,
	columns: readonly LiveQueryColumn[],
	parsers: PostgreSQLParserRegistry,
): PaginationOrdering<Row, Demand> {
	const declaration = declarations.get(ordering);
	if (!declaration) return ordering;
	const types = declaration.map(({ column }) => {
		const metadata = columns.find((field) => field.name === column);
		const type = (Object.keys(paginationTypeOids) as PaginationType[]).find(
			(key) => paginationTypeOids[key] === metadata?.type_oid,
		);
		if (!metadata || !type || metadata.codec !== "pg_text")
			throw new Error(
				`Unsupported pagination ordering column ${JSON.stringify(column)}; use custom compare/createDemand callbacks`,
			);
		if (!parsers.isDefault(metadata.type_oid))
			throw new Error(
				`Declarative pagination requires supported default decoding for ${JSON.stringify(column)}; use custom compare/createDemand callbacks`,
			);
		return type;
	});
	return makeOrdering<Row>(
		declaration,
		types,
	) as unknown as PaginationOrdering<Row, Demand>;
}

function makeOrdering<Row>(
	ordering: readonly PaginationColumn[],
	types?: readonly PaginationType[],
): PaginationOrdering<Row, PaginationDemand> {
	const values = (row: Row): PaginationValue[] =>
		ordering.map(({ column }, index) => {
			const value = (row as Record<string, unknown>)[column];
			if (types) paginationTypedValue(value, types[index]);
			else paginationValue(value);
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
				// Canonical lowercase UUIDs sort lexically in PostgreSQL byte order.
				const compared =
					typeof x === "string" &&
					typeof y === "string" &&
					types?.[index] !== "uuid"
						? compareText(x, y)
						: x < y
							? -1
							: 1;
				return direction === "desc" ? -compared : compared;
			}
			return 0;
		},
		createDemand({ after, limit }) {
			if (!types)
				throw new Error(
					"Declarative pagination demand requires parent subscription metadata",
				);
			if (!Number.isSafeInteger(limit) || limit <= 0)
				throw new Error(
					"Pagination limit must be a positive safe integer",
				);
			return {
				version: 1,
				ordering: ordering.map((column, index) => ({
					...column,
					type: types[index],
				})),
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
