// Demand compilation follows the parameterized PostgreSQL approach described
// in THIRD_PARTY_NOTICES.md. PostgreSQL evaluates the emitted expressions.
import { type RawSqlParameter, rawSql } from "@neon/realtime/server";
import type { IR } from "@tanstack/db";

import type { SubsetScalar } from "./literals.js";
import type { SubsetRead } from "./reads.js";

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

/** Compile validated demand to native PostgreSQL SQL with bound values. */
export function compileSubsetRead(read: SubsetRead) {
	const parameters: RawSqlParameter[] = [];
	const checked = (sql: string) => {
		if (sql.length > 131_072)
			throw new Error("Subset SQL exceeds its supported size");
		return sql;
	};
	const parameter = (value: RawSqlParameter) => {
		if (parameters.length >= 256)
			throw new Error(
				"Subset read exceeds the supported parameter count",
			);
		parameters.push(value);
		return `$${parameters.length}`;
	};
	const scalar = (value: SubsetScalar, typedText = false): string => {
		if (value === null) return "NULL";
		if (typeof value === "string") {
			assertPostgresText(value);
			return parameter(value) + (typedText ? "::pg_catalog.text" : "");
		}
		if (value instanceof Date)
			return `${parameter(value.toISOString())}::pg_catalog.timestamptz`;
		const cast =
			typeof value === "boolean"
				? "bool"
				: typeof value === "bigint"
					? "numeric"
					: "float8";
		return `${parameter(value)}::pg_catalog.${cast}`;
	};
	const expression = (
		node: IR.BasicExpression,
		typedText = false,
	): string => {
		if (node.type === "ref") {
			const [name] = node.path;
			if (
				node.path.length !== 1 ||
				name === undefined ||
				node.sourceAlias !== undefined
			)
				throw new Error(
					"Subset fields must refer to direct parent outputs",
				);
			return `"__parent".${identifier(name)}`;
		}
		if (node.type === "val")
			return Array.isArray(node.value)
				? checked(
						`ARRAY[${node.value.map((value) => scalar(value)).join(", ")}]`,
					)
				: scalar(node.value as SubsetScalar, typedText);
		const { name, args } = node;
		const arity = Object.hasOwn(ARITY, name) ? ARITY[name] : undefined;
		if (!arity) throw new Error(`Unsupported subset function: ${name}`);
		if (args.length < arity[0] || args.length > arity[1])
			throw new Error(
				`Invalid argument count for subset function: ${name}`,
			);
		if (name === "in") {
			const [leftNode, right] = args;
			if (!leftNode || !right) throw new Error("Invalid in arguments");
			const noMatchContext =
				right.type === "val" &&
				(!Array.isArray(right.value) || right.value.length === 0);
			const left = expression(leftNode, noMatchContext);
			let matched: string;
			if (right.type === "val" && Array.isArray(right.value)) {
				matched =
					right.value.length === 0
						? "FALSE"
						: `(${left}) IN (${right.value.map((value) => scalar(value)).join(", ")})`;
			} else if (right.type === "val") {
				if (typeof right.value === "string")
					assertPostgresText(right.value);
				matched = "FALSE";
			} else matched = `(${left}) = ANY(${expression(right)})`;
			// Membership supplies a parameter's type before its repeated IS NULL use.
			return checked(
				`(CASE WHEN COALESCE((${matched}), FALSE) THEN TRUE WHEN (${left}) IS NULL THEN NULL::pg_catalog.bool ELSE FALSE END)`,
			);
		}
		const sql = args.map((arg) =>
			expression(arg, ["isNull", "isUndefined"].includes(name)),
		);
		const unary = sql[0];
		const pair = (operator: string) =>
			checked(`((${sql[0]}) ${operator} (${sql[1]}))`);
		switch (name) {
			case "eq":
				return pair("=");
			case "gt":
				return pair(">");
			case "gte":
				return pair(">=");
			case "lt":
				return pair("<");
			case "lte":
				return pair("<=");
			case "like":
				return checked(`((${sql[0]}) LIKE (${sql[1]}) ESCAPE '')`);
			case "ilike":
				return checked(`((${sql[0]}) ILIKE (${sql[1]}) ESCAPE '')`);
			case "and":
			case "or":
				return checked(
					sql.length === 0
						? name === "and"
							? "TRUE"
							: "FALSE"
						: `(${sql.map((value) => `(${value})`).join(name === "and" ? " AND " : " OR ")})`,
				);
			case "not":
				return checked(`(NOT (${unary}))`);
			case "isNull":
				return checked(`((${unary}) IS NULL)`);
			// Retain the operand until PostgreSQL analysis validates its fields/types.
			// Ordinary PostgreSQL row values are never JavaScript undefined.
			case "isUndefined":
				return checked(`((${unary}) IS NULL AND FALSE)`);
			case "upper":
			case "lower":
				return checked(`pg_catalog.${name}(${sql.join(", ")})`);
			case "length":
				return checked(`COALESCE(pg_catalog.length(${unary}), 0)`);
			case "concat":
				return checked(
					sql.length === 0
						? "''::pg_catalog.text"
						: `pg_catalog.concat(${sql.map((value) => `(${value})::pg_catalog.text`).join(", ")})`,
				);
			case "coalesce":
				return checked(
					sql.length === 0 ? "NULL" : `COALESCE(${sql.join(", ")})`,
				);
			case "add":
			case "subtract":
			case "multiply":
			case "divide": {
				const left = `COALESCE((${sql[0]}), 0)`;
				const right = `COALESCE((${sql[1]}), 0)`;
				if (name === "divide")
					return checked(
						`((${left})::pg_catalog.float8 / NULLIF((${right})::pg_catalog.float8, 0))`,
					);
				const operator =
					name === "add" ? "+" : name === "subtract" ? "-" : "*";
				return checked(`((${left}) ${operator} (${right}))`);
			}
			case "caseWhen": {
				const parts = ["CASE"];
				for (let index = 0; index + 1 < sql.length; index += 2)
					parts.push(`WHEN (${sql[index]}) THEN (${sql[index + 1]})`);
				if (sql.length % 2 === 1)
					parts.push(`ELSE (${sql[sql.length - 1]})`);
				parts.push("END");
				return checked(parts.join(" "));
			}
			default:
				throw new Error(`Unsupported subset function: ${name}`);
		}
	};
	let sql = "SELECT * FROM __parent";
	if (read.where) sql += ` WHERE ${expression(read.where)}`;
	if (read.orderBy?.length)
		sql += ` ORDER BY ${read.orderBy
			.map(({ expression: term, compareOptions }) => {
				if (term.type !== "ref")
					throw new Error(
						"Subset ordering requires a direct parent output",
					);
				return `${expression(term)} ${compareOptions.direction === "desc" ? "DESC" : "ASC"} NULLS ${compareOptions.nulls === "first" ? "FIRST" : "LAST"}`;
			})
			.join(", ")}`;
	if (read.limit !== undefined) sql += ` LIMIT ${parameter(read.limit)}`;
	if (read.offset !== undefined) sql += ` OFFSET ${parameter(read.offset)}`;
	checked(sql);
	if (new TextEncoder().encode(sql).length > 131_072)
		throw new Error("Subset SQL exceeds its supported size");
	return rawSql(sql, parameters);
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
