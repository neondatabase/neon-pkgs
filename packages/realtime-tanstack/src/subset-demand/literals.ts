import type { DemandBudget } from "./budget.js";

export type SubsetScalar = null | boolean | string | number | bigint | Date;
export type SubsetLiteral = SubsetScalar | readonly SubsetScalar[];

type EncodedScalar =
	| null
	| boolean
	| string
	| number
	| { readonly type: "bigint"; readonly value: string }
	| { readonly type: "date"; readonly value: number }
	| { readonly type: "negative-zero" };

/** Tags appear only at known literal sites; object literals are unsupported. */
export type EncodedLiteral = EncodedScalar | readonly EncodedScalar[];

export function encodeLiteral(
	value: unknown,
	budget: DemandBudget,
): EncodedLiteral {
	if (Array.isArray(value)) {
		budget.list(value);
		return Array.from(value, (item) => encodeScalar(item, budget));
	}
	return encodeScalar(value, budget);
}

export function decodeLiteral(
	value: unknown,
	budget: DemandBudget,
): SubsetLiteral {
	if (Array.isArray(value)) {
		budget.list(value);
		return Array.from(value, (item) => decodeScalar(item, budget));
	}
	return decodeScalar(value, budget);
}

function encodeScalar(value: unknown, budget: DemandBudget): EncodedScalar {
	budget.consume();
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") return budget.string(value);
	if (typeof value === "number" && Number.isFinite(value)) {
		return Object.is(value, -0) ? { type: "negative-zero" } : value;
	}
	if (typeof value === "bigint") {
		return { type: "bigint", value: budget.string(value.toString()) };
	}
	if (value instanceof Date) {
		const time = Date.prototype.getTime.call(value);
		if (Number.isFinite(time)) return { type: "date", value: time };
	}
	throw unsupportedLiteral();
}

function decodeScalar(value: unknown, budget: DemandBudget): SubsetScalar {
	budget.consume();
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") return budget.string(value);
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw unsupportedLiteral();
	}
	const record = value as Record<string, unknown>;
	if (
		Object.hasOwn(record, "type") &&
		record.type === "negative-zero" &&
		Object.keys(record).length === 1
	) {
		return -0;
	}
	if (
		Object.keys(record).length !== 2 ||
		!Object.hasOwn(record, "type") ||
		!Object.hasOwn(record, "value")
	) {
		throw unsupportedLiteral();
	}
	if (record.type === "bigint" && typeof record.value === "string") {
		const text = budget.string(record.value);
		if (!/^-?(0|[1-9][0-9]*)$/.test(text) || text === "-0") {
			throw unsupportedLiteral();
		}
		return BigInt(text);
	}
	if (
		record.type === "date" &&
		typeof record.value === "number" &&
		Number.isSafeInteger(record.value) &&
		Math.abs(record.value) <= 8_640_000_000_000_000
	) {
		return new Date(record.value);
	}
	throw unsupportedLiteral();
}

function unsupportedLiteral() {
	return new Error(
		"Unsupported subset literal: expected a finite scalar, valid Date, bigint or flat scalar list",
	);
}
