import { expect, it, vi } from "vitest";
import {
	bindPaginationOrdering,
	createPaginationOrdering as declareOrdering,
} from "../client/pagination/ordering.js";
import { createParserRegistry } from "../client/postgres/parsers.js";
import type { PaginationColumn } from "../pagination/demand.js";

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
					: 23,
			typmod: -1,
			codec: "pg_text" as const,
		})),
		createParserRegistry(undefined),
	);
}

import type { SealedSubset } from "../client/sealed-subset.js";
import { createPaginationSubsetSealer } from "./pagination-sealer.js";
import type { RawSqlQuery } from "./raw-sql.js";

it("keeps caller values out of SQL and quotes exposed identifiers", async () => {
	const sealSubset = vi.fn(
		async (_read: RawSqlQuery<unknown>) =>
			({}) as SealedSubset<{ id: number }>,
	);
	const order = createPaginationOrdering<{ 'a"b': string; id: number }>([
		{ column: 'a"b' },
		{ column: "id" },
	]);
	const value = "'); DROP TABLE items; --";
	const demand = order.createDemand({
		after: { 'a"b': value, id: 2 },
		limit: 5,
	});
	const validate = vi.fn();
	const result = await createPaginationSubsetSealer(
		{ sealSubset },
		{ validate },
	)(JSON.parse(JSON.stringify(demand)));
	const read = sealSubset.mock.calls[0][0];
	expect(read.sql).toContain('"__parent"."a""b"');
	expect(read.sql).not.toContain(value);
	expect(read.sql).not.toContain("__neon_pagination");
	expect(read.sql).toContain('COLLATE pg_catalog."C"');
	expect(read.sql).toContain("AS pg_catalog.int4)");
	expect(read.parameters[0].value).toBe(value);
	expect(validate).toHaveBeenCalledOnce();
	expect(result).toHaveLength(1);
});

it("runs structural validation before policy, and policy before sealing", async () => {
	const sealSubset = vi.fn(
		async (_read: RawSqlQuery<unknown>) => ({}) as SealedSubset<unknown>,
	);
	const validate = vi.fn(() => {
		throw new Error("limit exceeds policy");
	});
	const seal = createPaginationSubsetSealer({ sealSubset }, { validate });
	await expect(seal({ version: 2 })).rejects.toThrow(/Invalid pagination/);
	expect(validate).not.toHaveBeenCalled();
	const demand = createPaginationOrdering<{ id: number }>([
		{ column: "id" },
	]).createDemand({ after: null, limit: 1000 });
	await expect(seal(demand)).rejects.toThrow("limit exceeds policy");
	expect(sealSubset).not.toHaveBeenCalled();
});

it.each([
	"asc",
	"desc",
] as const)("uses native UUID ordering and parameterized continuation (%s)", async (direction) => {
	const sealSubset = vi.fn(
		async (_read: RawSqlQuery<unknown>) => ({}) as SealedSubset<unknown>,
	);
	const seal = createPaginationSubsetSealer({ sealSubset });
	const ordering = [
		{ column: "token", direction, nulls: "last", type: "uuid" },
	];
	for (const after of [
		null,
		["80000000-0000-0000-0000-000000000000"],
		[null],
	]) {
		await seal({ version: 1, ordering, after, limit: 5 });
		const read = sealSubset.mock.calls.at(-1)?.[0];
		expect(read?.sql).toContain(
			`ORDER BY CAST("__parent"."token" AS pg_catalog.uuid) ${direction.toUpperCase()} NULLS LAST`,
		);
		expect(read?.sql).not.toContain("pg_catalog.text");
		expect(read?.sql).not.toContain("COLLATE");
		if (after?.[0]) {
			expect(read?.sql).toContain(
				`CAST("__parent"."token" AS pg_catalog.uuid) ${direction === "asc" ? ">" : "<"} CAST($1 AS pg_catalog.uuid)`,
			);
			expect(
				read?.parameters.map((parameter) => parameter.value),
			).toEqual([after[0], "5"]);
		}
	}
	await expect(
		seal({
			version: 1,
			ordering,
			after: ["FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"],
			limit: 5,
		}),
	).rejects.toThrow(/supported uuid decoding/);
	expect(sealSubset).toHaveBeenCalledTimes(3);
});

it("rejects invalid or extra transport fields and mismatched boundary width", async () => {
	const seal = createPaginationSubsetSealer({
		sealSubset: async () => ({}) as SealedSubset<unknown>,
	});
	const demand = createPaginationOrdering<{ id: number }>([
		{ column: "id" },
	]).createDemand({ after: null, limit: 5 });
	for (const invalid of [
		{ ...demand, extra: true },
		{ ...demand, ordering: [{ ...demand.ordering[0], type: "int8" }] },
		{
			...demand,
			ordering: [{ ...demand.ordering[0], type: "text); SELECT 1; --" }],
		},
		{ ...demand, after: ["2"] },
		{ ...demand, after: [] },
		{ ...demand, after: [{}] },
		{ ...demand, limit: NaN },
	]) {
		await expect(seal(invalid)).rejects.toThrow();
	}
});
