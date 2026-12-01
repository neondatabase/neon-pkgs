import { type RawSqlParameter, rawSql } from "@neon/realtime/server";
import type { IR } from "@tanstack/db";

import type { SubsetScalar } from "./literals.js";
import type { SubsetRead } from "./reads.js";

/**
 * These internal expression markers are lowered by Realtime before PostgreSQL
 * analysis, using the captured parent's actual output types. They deliberately
 * avoid inferring JavaScript value semantics from an application's ORM types.
 */
const SCHEMA = "__neon_tanstack_v1";
const ARITY: Readonly<Record<string, readonly [number, number]>> = {
	eq: [2, 2],
	gt: [2, 2],
	gte: [2, 2],
	lt: [2, 2],
	lte: [2, 2],
	in: [2, 2],
	like: [2, 2],
	ilike: [2, 2],
	and: [0, 20_000],
	or: [0, 20_000],
	not: [1, 1],
	isNull: [1, 1],
	isUndefined: [1, 1],
	upper: [1, 1],
	lower: [1, 1],
	length: [1, 1],
	concat: [0, 20_000],
	add: [2, 2],
	subtract: [2, 2],
	multiply: [2, 2],
	divide: [2, 2],
	coalesce: [0, 20_000],
	caseWhen: [2, 20_000],
};

/** Compile an already decoded, validated read. Values never become SQL text. */
export function compileSubsetRead(read: SubsetRead) {
	const parameters: RawSqlParameter[] = [];
	const parameter = (value: RawSqlParameter) => {
		parameters.push(value);
		if (parameters.length > 256) {
			throw new Error(
				"Subset read exceeds the supported parameter count",
			);
		}
		return `$${parameters.length}`;
	};
	const scalar = (value: SubsetScalar): string => {
		if (value === null) return call("null", []);
		if (typeof value === "string") assertPostgresText(value);
		if (value instanceof Date) {
			return call("date", [parameter(value.getTime())]);
		}
		return call(typeof value, [parameter(value)]);
	};
	const expression = (node: IR.BasicExpression): string => {
		switch (node.type) {
			case "ref": {
				const [name] = node.path;
				if (
					node.path.length !== 1 ||
					name === undefined ||
					node.sourceAlias !== undefined
				) {
					throw new Error(
						"Subset fields must refer to direct parent outputs",
					);
				}
				return `"__parent".${identifier(name)}`;
			}
			case "val":
				return Array.isArray(node.value)
					? call("list", node.value.map(scalar))
					: scalar(node.value as SubsetScalar);
			case "func": {
				const arity = Object.hasOwn(ARITY, node.name)
					? ARITY[node.name]
					: undefined;
				if (!arity) {
					throw new Error(
						`Unsupported subset function: ${node.name}`,
					);
				}
				if (
					node.args.length < arity[0] ||
					node.args.length > arity[1]
				) {
					throw new Error(
						`Invalid argument count for subset function: ${node.name}`,
					);
				}
				return call(node.name, node.args.map(expression));
			}
		}
	};
	let sql = "SELECT * FROM __parent";
	if (read.where) sql += ` WHERE ${expression(read.where)}`;
	if (read.orderBy?.length) {
		sql += ` ORDER BY ${read.orderBy
			.map(({ expression: term, compareOptions }) => {
				if (term.type !== "ref") {
					throw new Error(
						"Automatic subset ordering requires direct parent output fields",
					);
				}
				if (
					compareOptions.stringSort &&
					compareOptions.stringSort !== "lexical"
				) {
					throw new Error(
						"Automatic subset ordering supports lexical string comparison; use a custom subset sealer for locale ordering",
					);
				}
				const direction =
					compareOptions.direction === "asc" ? "ASC" : "DESC";
				const nulls =
					compareOptions.nulls === "first" ? "FIRST" : "LAST";
				return `${call("sort", [expression(term)])} ${direction} NULLS ${nulls}`;
			})
			.join(", ")}`;
	}
	if (read.limit !== undefined) sql += ` LIMIT ${parameter(read.limit)}`;
	if (read.offset !== undefined) sql += ` OFFSET ${parameter(read.offset)}`;
	if (new TextEncoder().encode(sql).length > 131_072) {
		throw new Error("Compiled subset SQL exceeds the supported size");
	}
	return rawSql(sql, parameters);
}

function call(name: string, args: readonly string[]) {
	return `"${SCHEMA}".${identifier(name)}(${args.join(", ")})`;
}

function identifier(value: string) {
	assertPostgresText(value);
	if (value.length === 0 || new TextEncoder().encode(value).length > 63) {
		throw new Error("Invalid subset field name");
	}
	return `"${value.replaceAll('"', '""')}"`;
}

function assertPostgresText(value: string) {
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		if (unit === 0) throw new Error("Subset SQL values cannot contain NUL");
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(++index);
			if (next >= 0xdc00 && next <= 0xdfff) continue;
		} else if (unit < 0xdc00 || unit > 0xdfff) {
			continue;
		}
		throw new Error("Subset SQL values require well-formed UTF-8 text");
	}
}
