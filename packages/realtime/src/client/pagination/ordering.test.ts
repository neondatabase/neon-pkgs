import { describe, expect, it } from "vitest";
import type { PaginationColumn } from "../../pagination/demand.js";
import { createParserRegistry } from "../postgres/parsers.js";
import {
	bindPaginationOrdering,
	createPaginationOrdering as declareOrdering,
} from "./ordering.js";

function createPaginationOrdering<Row>(
	columns: readonly PaginationColumn<Extract<keyof Row, string>>[],
) {
	return bindPaginationOrdering(
		declareOrdering<Row>(columns),
		columns.map(({ column }) => ({
			name: column,
			type_oid: ["text", 'a"b'].includes(column)
				? 25
				: column === "flag"
					? 16
					: column === "token"
						? 2950
						: 23,
			typmod: -1,
			codec: "pg_text" as const,
		})),
		createParserRegistry(undefined),
	);
}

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
				ordering: [
					{
						column: "flag",
						direction: "asc",
						nulls: "last",
						type: "bool",
					},
				],
				after: [null],
				limit: 1,
			},
		);
	});

	it.each([
		"asc",
		"desc",
	] as const)("compares canonical UUIDs in native byte order (%s), including nulls and ties", (direction) => {
		type Row = { token: string | null; id: number };
		const tokens = [
			"00000000-0000-0000-0000-000000000000",
			"00000000-0000-0000-0000-00000000000f",
			"00000000-0000-0000-0000-000000000010",
			"00000000-0000-0000-0001-000000000000",
			"00000000-0000-0001-0000-000000000000",
			"00000000-0001-0000-0000-000000000000",
			"00000001-0000-0000-0000-000000000000",
			"7fffffff-ffff-ffff-ffff-ffffffffffff",
			"80000000-0000-0000-0000-000000000000",
			"ffffffff-ffff-ffff-ffff-ffffffffffff",
		];
		const rows: Row[] = tokens.map((token, id) => ({ token, id }));
		rows.push({ token: tokens[0], id: 20 });
		for (const nulls of ["first", "last"] as const) {
			const order = createPaginationOrdering<Row>([
				{ column: "token", direction, nulls },
				{ column: "id" },
			]);
			const nullRow = { token: null, id: 21 };
			const ordered =
				direction === "asc"
					? [rows[0], rows[10], ...rows.slice(1, 10)]
					: [...rows.slice(1, 10).reverse(), rows[0], rows[10]];
			expect(
				[...rows].reverse().concat(nullRow).sort(order.compare),
			).toEqual(
				nulls === "first"
					? [nullRow, ...ordered]
					: [...ordered, nullRow],
			);
			expect(
				order.createDemand({ after: rows[8], limit: 2 }).after,
			).toEqual([tokens[8], 8]);
		}
	});

	it.each([
		"FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
		"00000000000000000000000000000000",
		"{00000000-0000-0000-0000-000000000000}",
		"00000000-0000-0000-0000-00000000000g",
	])("rejects noncanonical UUID decoding: %s", (token) => {
		const order = createPaginationOrdering<{ token: string }>([
			{ column: "token" },
		]);
		expect(() => order.compare({ token }, { token })).toThrow(
			/supported uuid decoding/,
		);
		expect(() =>
			order.createDemand({ after: { token }, limit: 1 }),
		).toThrow(/supported uuid decoding/);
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
		).toThrow(/supported int4 decoding/);
	});
});

it("rejects comparison-sensitive parser overrides and unknown mappings before constructing demand", () => {
	const declaration = declareOrdering<{ id: number }>([{ column: "id" }]);
	const columns = [
		{ name: "id", type_oid: 23, typmod: -1, codec: "pg_text" as const },
	];
	expect(() =>
		bindPaginationOrdering(
			declaration,
			columns,
			createParserRegistry({ 23: (value) => Number(value) + 1 }),
		),
	).toThrow(/default decoding/);
	for (const type_oid of [20, 1700, 700, 701, 1082, 1114, 1184, 1007, 90000])
		expect(() =>
			bindPaginationOrdering(
				declaration,
				[{ ...columns[0], type_oid }],
				createParserRegistry(undefined),
			),
		).toThrow(/Unsupported pagination/);
	expect(() =>
		bindPaginationOrdering(
			declaration,
			[{ ...columns[0], name: "other" }],
			createParserRegistry(undefined),
		),
	).toThrow(/Unsupported pagination/);
	const custom = {
		compare: (a: { id: number }, b: { id: number }) => a.id - b.id,
		createDemand: () => ({ custom: true }),
	};
	expect(
		bindPaginationOrdering(
			custom,
			[{ ...columns[0], type_oid: 20 }],
			createParserRegistry(undefined),
		),
	).toBe(custom);
});
