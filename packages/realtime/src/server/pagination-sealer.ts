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
	const call = (name: string, args: readonly string[]) =>
		`"__neon_pagination_v1"."${name}"(${args.join(", ")})`;
	const field = (column: string) =>
		`"__parent"."${column.replaceAll('"', '""')}"`;
	const literal = (value: PaginationValue) => {
		if (value === null) return call("null", []);
		parameters.push(value);
		return call(typeof value, [`$${parameters.length}`]);
	};
	let sql = "SELECT * FROM __parent";
	if (demand.after !== null) {
		const terms: string[] = [];
		const prefix: string[] = [];
		for (let index = 0; index < demand.ordering.length; index++) {
			const { column, direction, nulls } = demand.ordering[index];
			const value = demand.after[index];
			const ref = field(column);
			const boundary = literal(value);
			const isNull = call("isNull", [ref]);
			const after =
				value === null
					? nulls === "first"
						? call("not", [isNull])
						: call("boolean", [literalBoolean(false)])
					: nulls === "last"
						? call("or", [
								isNull,
								call(direction === "desc" ? "lt" : "gt", [
									ref,
									boundary,
								]),
							])
						: call(direction === "desc" ? "lt" : "gt", [
								ref,
								boundary,
							]);
			terms.push(call("and", [...prefix, after]));
			prefix.push(value === null ? isNull : call("eq", [ref, boundary]));
		}
		sql += ` WHERE ${call("or", terms)}`;
	}
	sql += ` ORDER BY ${demand.ordering.map(({ column, direction, nulls }) => `${call("sort", [field(column)])} ${direction === "desc" ? "DESC" : "ASC"} NULLS ${nulls === "first" ? "FIRST" : "LAST"}`).join(", ")}`;
	parameters.push(demand.limit);
	sql += ` LIMIT $${parameters.length}`;
	return rawSql(sql, parameters);

	function literalBoolean(value: boolean) {
		parameters.push(value);
		return `$${parameters.length}`;
	}
}
