import { IR } from "@tanstack/db";

import { DemandBudget } from "./budget.js";
import { decodeLiteral, encodeLiteral } from "./literals.js";
import type {
	DemandData,
	SerializedComparison,
	SerializedExpression,
	SerializedSubsetDemand,
	SubsetDemand,
} from "./types.js";

const DEMAND_KEYS = ["where", "orderBy", "limit", "offset", "cursor"];

export function encodeSubsetDemand(
	demand: SubsetDemand,
): SerializedSubsetDemand {
	const budget = new DemandBudget();
	return {
		version: 1,
		demand: transformDemand(demand, budget, (value) =>
			encodeExpression(value, budget, 0),
		),
	};
}

export function decodeSubsetDemand(payload: unknown): SubsetDemand {
	const budget = new DemandBudget();
	const envelope = record(payload, budget, ["version", "demand"]);
	if (
		!Object.hasOwn(envelope, "version") ||
		envelope.version !== 1 ||
		!Object.hasOwn(envelope, "demand")
	) {
		throw invalid("unsupported payload version or missing demand");
	}
	const demand = record(envelope.demand, budget, DEMAND_KEYS);
	const decoded = transformDemand(demand, budget, (value) =>
		decodeExpression(value, budget, 0),
	);
	// Validated comparison options are data-only native options. The decoder
	// restores native IR classes; its generic result brand carries no runtime data.
	return decoded as SubsetDemand;
}

function transformDemand<Expression>(
	input: unknown,
	budget: DemandBudget,
	expression: (value: unknown) => Expression,
): DemandData<Expression, SerializedComparison> {
	const value = record(input, budget);
	const result: {
		where?: Expression;
		orderBy?: {
			expression: Expression;
			compareOptions: SerializedComparison;
		}[];
		limit?: number;
		offset?: number;
		cursor?: {
			whereFrom: Expression;
			whereCurrent: Expression;
			lastKey?: string | number;
		};
	} = {};
	if (value.where !== undefined) result.where = expression(value.where);
	if (value.orderBy !== undefined) {
		if (!Array.isArray(value.orderBy))
			throw invalid("orderBy must be a list");
		budget.list(value.orderBy);
		result.orderBy = Array.from(value.orderBy, (item) => {
			const clause = record(item, budget, [
				"expression",
				"compareOptions",
			]);
			return {
				expression: expression(clause.expression),
				compareOptions: comparison(clause.compareOptions, budget),
			};
		});
	}
	for (const key of ["limit", "offset"] as const) {
		if (value[key] !== undefined) result[key] = bound(value[key], key);
	}
	if (value.cursor !== undefined) {
		const cursor = record(value.cursor, budget, [
			"whereFrom",
			"whereCurrent",
			"lastKey",
		]);
		result.cursor = {
			whereFrom: expression(cursor.whereFrom),
			whereCurrent: expression(cursor.whereCurrent),
		};
		if (cursor.lastKey !== undefined) {
			if (typeof cursor.lastKey === "string")
				result.cursor.lastKey = budget.string(cursor.lastKey);
			else if (
				typeof cursor.lastKey === "number" &&
				Number.isFinite(cursor.lastKey)
			) {
				// Row keys are identities rather than numerical expressions: -0 and 0
				// identify the same JavaScript Map entry.
				result.cursor.lastKey = cursor.lastKey;
			} else
				throw invalid(
					"cursor lastKey must be a string or finite number",
				);
		}
	}
	return result;
}

function encodeExpression(
	input: unknown,
	budget: DemandBudget,
	depth: number,
): SerializedExpression {
	budget.consume(64, depth);
	const value = record(input, budget);
	switch (value.type) {
		case "ref": {
			if (value.sourceAlias !== undefined)
				throw invalid(
					"subset references must be normalized to their collection",
				);
			return { type: "ref", path: path(value.path, budget) };
		}
		case "val":
			return { type: "val", value: encodeLiteral(value.value, budget) };
		case "func":
			return {
				type: "func",
				name: text(value.name, budget),
				args: argumentsList(value.args, budget).map((arg) =>
					encodeExpression(arg, budget, depth + 1),
				),
			};
		default:
			throw invalid(
				"expected a scalar property, literal or function expression",
			);
	}
}

function decodeExpression(
	input: unknown,
	budget: DemandBudget,
	depth: number,
): IR.BasicExpression<boolean> {
	budget.consume(64, depth);
	const value = record(input, budget);
	switch (value.type) {
		case "ref":
			onlyKeys(value, ["type", "path"]);
			return new IR.PropRef<boolean>(path(value.path, budget));
		case "val":
			onlyKeys(value, ["type", "value"]);
			// Literal values are checked by the operator compiler separately; IR's
			// generic result brand does not encode an expression's dynamic type.
			return new IR.Value(
				decodeLiteral(value.value, budget),
			) as IR.BasicExpression<boolean>;
		case "func":
			onlyKeys(value, ["type", "name", "args"]);
			return new IR.Func<boolean>(
				text(value.name, budget),
				argumentsList(value.args, budget).map((arg) =>
					decodeExpression(arg, budget, depth + 1),
				),
			);
		default:
			throw invalid(
				"expected a scalar property, literal or function expression",
			);
	}
}

function comparison(
	input: unknown,
	budget: DemandBudget,
): SerializedComparison {
	const value = record(input, budget, [
		"direction",
		"nulls",
		"stringSort",
		"locale",
		"localeOptions",
	]);
	if (value.direction !== "asc" && value.direction !== "desc")
		throw invalid("invalid ordering direction");
	if (value.nulls !== "first" && value.nulls !== "last")
		throw invalid("invalid null ordering");
	const result: {
		direction: "asc" | "desc";
		nulls: "first" | "last";
		stringSort?: "lexical" | "locale";
		locale?: string;
		localeOptions?: Record<string, string | boolean>;
	} = { direction: value.direction, nulls: value.nulls };
	if (value.stringSort !== undefined) {
		if (value.stringSort !== "lexical" && value.stringSort !== "locale") {
			throw invalid(
				"custom comparison functions cannot be sent to a subset server",
			);
		}
		result.stringSort = value.stringSort;
	}
	if (value.locale !== undefined) result.locale = text(value.locale, budget);
	if (value.localeOptions !== undefined) {
		const options = record(value.localeOptions, budget, [
			"usage",
			"localeMatcher",
			"collation",
			"numeric",
			"caseFirst",
			"sensitivity",
			"ignorePunctuation",
		]);
		const output: Record<string, string | boolean> = {};
		for (const [key, entry] of Object.entries(options)) {
			if (entry === undefined) continue;
			if (typeof entry === "boolean") output[key] = entry;
			else if (typeof entry === "string")
				output[key] = budget.string(entry);
			else throw invalid("locale options must be strings or booleans");
		}
		result.localeOptions = output;
	}
	return result;
}

function record(
	value: unknown,
	budget: DemandBudget,
	keys?: readonly string[],
): Record<string, unknown> {
	budget.consume();
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw invalid("expected an object");
	const result = value as Record<string, unknown>;
	if (keys) onlyKeys(result, keys);
	return result;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]) {
	if (Object.keys(value).some((key) => !keys.includes(key)))
		throw invalid("unexpected payload field");
}

function text(value: unknown, budget: DemandBudget): string {
	if (typeof value !== "string" || value.length === 0)
		throw invalid("expected a nonempty name");
	return budget.string(value);
}

function path(value: unknown, budget: DemandBudget): string[] {
	if (!Array.isArray(value) || value.length === 0)
		throw invalid("property path must contain a field name");
	budget.list(value);
	return Array.from(value, (part) => text(part, budget));
}

function argumentsList(value: unknown, budget: DemandBudget): unknown[] {
	if (!Array.isArray(value))
		throw invalid("function arguments must be a list");
	budget.list(value);
	return Array.from(value);
}

function bound(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw invalid(`${name} must be a nonnegative safe integer`);
	return value;
}

function invalid(reason: string) {
	return new Error(`Invalid subset demand: ${reason}`);
}
