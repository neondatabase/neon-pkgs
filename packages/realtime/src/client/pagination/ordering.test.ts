import { describe, expect, it } from "vitest";
import { createPaginationOrdering } from "./ordering.js";

describe("declarative PostgreSQL ordering", () => {
	it("keeps null placement independent of direction and uses the supplied tie-breaker", () => {
		type Row = { id: number; priority: number | null };
		const order = createPaginationOrdering<Row>([
			{ column: "priority", direction: "desc", nulls: "last" },
			{ column: "id" },
		]);
		const rows: Row[] = [
			{ id: 4, priority: null },
			{ id: 3, priority: 2 },
			{ id: 2, priority: 7 },
			{ id: 1, priority: 7 },
		];
		expect(rows.sort(order.compare).map((row) => row.id)).toEqual([
			1, 2, 3, 4,
		]);
		expect(order.createDemand({ after: rows[1], limit: 2 }).after).toEqual([
			7, 2,
		]);
		const defaults = createPaginationOrdering<Row>([
			{ column: "priority", direction: "desc" },
			{ column: "id" },
		]);
		expect([...rows].sort(defaults.compare).map((row) => row.id)).toEqual([
			4, 1, 2, 3,
		]);
	});

	it("matches C collation for Unicode code points, including supplementary characters", () => {
		const order = createPaginationOrdering<{ text: string }>([
			{ column: "text" },
		]);
		const sorted = ["𐀀", "\ue000", "ä", "Z", "a", ""]
			.map((text) => ({ text }))
			.sort(order.compare)
			.map((row) => row.text);
		expect(sorted).toEqual(["", "Z", "a", "ä", "\ue000", "𐀀"]);
	});

	it("captures an immutable declaration and serializes boolean/null boundary values", () => {
		const columns: { column: "flag"; direction?: "asc" | "desc" }[] = [
			{ column: "flag" },
		];
		const order = createPaginationOrdering<{ flag: boolean | null }>(
			columns,
		);
		columns[0].direction = "desc";
		expect(order.compare({ flag: false }, { flag: true })).toBeLessThan(0);
		expect(order.createDemand({ after: { flag: null }, limit: 1 })).toEqual(
			{
				version: 1,
				ordering: [{ column: "flag", direction: "asc", nulls: "last" }],
				after: [null],
				limit: 1,
			},
		);
	});

	it.each([
		NaN,
		Infinity,
		1.5,
		9007199254740992,
		undefined,
		new Date(),
		1n,
		{},
		"\u0000",
		"\ud800",
	])("rejects unsupported values: %s", (bad) => {
		const order = createPaginationOrdering<{ value: unknown }>([
			{ column: "value" },
		]);
		expect(() =>
			order.createDemand({ after: { value: bad }, limit: 1 }),
		).toThrow();
	});

	it("rejects ambiguous declarations and invalid limits", () => {
		expect(() => createPaginationOrdering<{ id: number }>([])).toThrow();
		expect(() =>
			createPaginationOrdering<{ id: number }>([
				{ column: "id" },
				{ column: "id" },
			]),
		).toThrow();
		const order = createPaginationOrdering<{ id: number }>([
			{ column: "id" },
		]);
		expect(() => order.createDemand({ after: null, limit: 0 })).toThrow();
		expect(() =>
			order.compare({ id: 1 }, { id: "1" as unknown as number }),
		).toThrow(/matching types/);
	});
});
