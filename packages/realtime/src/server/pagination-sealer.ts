import type { SealedSubset } from "../client/sealed-subset.js";
import type { NonEmptyArray } from "../client/sealing.js";
import type {
	PaginationDemand,
	PaginationValue,
} from "../pagination/demand.js";
import { paginationDemand } from "../pagination/demand.js";
import { type RawSqlParameter, type RawSqlQuery, rawSql } from "./realtime.js";

/** Typed transport metadata follows the shared query-handler sealer convention. */
export type PaginationSubsetSealer<Row> = ((
	demand: unknown,
) => Promise<NonEmptyArray<SealedSubset<Row>>>) & {
	readonly __demand?: PaginationDemand;
};

/** Compile declared ordering into a forward subset of the authorized parent. */
export function createPaginationSubsetSealer<Row>(
	query: {
		sealSubset(query: RawSqlQuery<unknown>): Promise<SealedSubset<Row>>;
	},
	options?: {
		readonly validate?: (demand: PaginationDemand) => void | Promise<void>;
	},
): PaginationSubsetSealer<Row> {
	return async (input: unknown) => {
		const demand = paginationDemand(input);
		const compiled = compile(demand);
		await options?.validate?.(demand);
		return [await query.sealSubset(compiled)];
	};
}

function compile(demand: PaginationDemand): RawSqlQuery<unknown> {
	const parameters: RawSqlParameter[] = [];
	const field = (column: string) =>
		`"__parent"."${column.replaceAll('"', '""')}"`;
	const operand = (
		sql: string,
		type: PaginationDemand["ordering"][number]["type"],
	) => {
		switch (type) {
			case "bool":
			case "int2":
			case "int4":
			case "uuid":
				return `CAST(${sql} AS pg_catalog.${type})`;
			case "text":
			case "varchar":
				return `(CAST(${sql} AS pg_catalog.text) COLLATE pg_catalog."C")`;
		}
	};
	const literal = (
		value: PaginationValue,
		type: PaginationDemand["ordering"][number]["type"],
	) => {
		parameters.push(value);
		return operand(`$${parameters.length}`, type);
	};
	let sql = "SELECT * FROM __parent";
	if (demand.after !== null) {
		const terms: string[] = [];
		const prefix: string[] = [];
		for (let index = 0; index < demand.ordering.length; index++) {
			const { column, direction, nulls, type } = demand.ordering[index];
			const value = demand.after[index];
			const ref = operand(field(column), type);
			const isNull = `${ref} IS NULL`;
			const boundary = value === null ? undefined : literal(value, type);
			const after =
				value === null
					? nulls === "first"
						? `${ref} IS NOT NULL`
						: "FALSE"
					: `(${nulls === "last" ? `${isNull} OR ` : ""}${ref} ${direction === "desc" ? "<" : ">"} ${boundary})`;
			terms.push(`(${[...prefix, after].join(" AND ")})`);
			prefix.push(value === null ? isNull : `${ref} = ${boundary}`);
		}
		sql += ` WHERE (${terms.join(" OR ")})`;
	}
	sql += ` ORDER BY ${demand.ordering.map(({ column, direction, nulls, type }) => `${operand(field(column), type)} ${direction === "desc" ? "DESC" : "ASC"} NULLS ${nulls === "first" ? "FIRST" : "LAST"}`).join(", ")}`;
	parameters.push(demand.limit);
	sql += ` LIMIT $${parameters.length}`;
	return rawSql(sql, parameters);
}
