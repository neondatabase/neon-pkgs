import { describe, expect, it } from "vitest";

import { DemandBudget } from "./budget.js";
import { decodeLiteral, encodeLiteral } from "./literals.js";

const scalarCases = [
	null,
	true,
	false,
	"",
	"日本語 😀 \u0000",
	0,
	-0,
	Number.MIN_VALUE,
	Number.MAX_VALUE,
	Number.MIN_SAFE_INTEGER,
	1.25,
	0n,
	-9223372036854775808n,
	90071992547409931234567890n,
	new Date(0),
	new Date("2026-12-01T19:00:00.123Z"),
	new Date(-8_640_000_000_000_000),
	new Date(8_640_000_000_000_000),
];

describe("subset literal transport", () => {
	it.each(
		scalarCases.map((value) => [String(value), value]),
	)("preserves %s through actual JSON", (_label, value) => {
		const wire: unknown = JSON.parse(
			JSON.stringify(encodeLiteral(value, new DemandBudget())),
		);
		expect(decodeLiteral(wire, new DemandBudget())).toEqual(value);
	});

	it("preserves mixed membership lists and empty lists", () => {
		for (const values of [[], scalarCases]) {
			const wire: unknown = JSON.parse(
				JSON.stringify(encodeLiteral(values, new DemandBudget())),
			);
			expect(decodeLiteral(wire, new DemandBudget())).toEqual(values);
		}
	});

	it.each([
		undefined,
		NaN,
		Infinity,
		-Infinity,
		new Date(NaN),
		{},
		{ type: "date", value: 1 },
		[[1]],
		new Uint8Array([1]),
		new Map(),
		new Set(),
		/pattern/,
		Symbol("id"),
		() => 1,
	])("rejects unsupported application values without JSON coercion: %s", (value) => {
		expect(() => encodeLiteral(value, new DemandBudget())).toThrow(
			"Unsupported subset literal",
		);
	});

	it.each([
		{ type: "date", value: "2026-12-01" },
		{ type: "date", value: 1.5 },
		{ type: "date", value: 8_640_000_000_000_001 },
		{ type: "date", value: NaN },
		{ type: "bigint", value: "01" },
		{ type: "bigint", value: "+1" },
		{ type: "bigint", value: "-0" },
		{ type: "bigint", value: "1e3" },
		{ type: "bigint", value: 1 },
		{ type: "negative-zero", value: 0 },
		{ type: "date", value: 0, unexpected: true },
		{ type: "custom", value: "anything" },
		{},
		[[1]],
		undefined,
		Infinity,
	])("rejects malformed wire literals: %j", (value) => {
		expect(() => decodeLiteral(value, new DemandBudget())).toThrow(
			"Unsupported subset literal",
		);
	});

	it("counts a shared budget across separate literals and array entries", () => {
		const budget = new DemandBudget();
		encodeLiteral("x".repeat(100_000), budget);
		expect(() => encodeLiteral("x".repeat(100_000), budget)).toThrow(
			"exceeds",
		);
		expect(() =>
			decodeLiteral(
				Array.from({ length: 20_001 }, () => null),
				new DemandBudget(),
			),
		).toThrow("exceeds");
		expect(() =>
			decodeLiteral(
				{ type: "bigint", value: "1".repeat(200_000) },
				new DemandBudget(),
			),
		).toThrow("exceeds");
	});

	it("rejects sparse and cyclic lists", () => {
		const cycle: unknown[] = [];
		cycle.push(cycle);
		for (const value of [new Array(1), cycle]) {
			expect(() => encodeLiteral(value, new DemandBudget())).toThrow();
			expect(() => decodeLiteral(value, new DemandBudget())).toThrow();
		}
	});
});
