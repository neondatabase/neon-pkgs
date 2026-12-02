import { IR } from "@tanstack/db";
import { describe, expect, it } from "vitest";

import { subsetReads } from "./reads.js";
import type { SubsetDemand } from "./types.js";

const value = <T>(literal: T) => new IR.Value(literal);
const ref = (name: string) => new IR.PropRef([name]);
const func = (name: string, ...args: IR.BasicExpression[]) =>
	new IR.Func<boolean>(name, args);

describe("TanStack cursor demand translation", () => {
	it("keeps a non-cursor offset and an explicit zero limit", () => {
		const where = func("eq", ref("active"), value(true));
		expect(subsetReads({ where, limit: 0, offset: 10 })).toEqual([
			{ where, limit: 0, offset: 10 },
		]);
	});

	it("does not cap boundary ties or reapply a cursor's offset", () => {
		const where = func("eq", ref("tenant"), value(7));
		const whereCurrent = func("eq", ref("priority"), value(10));
		const whereFrom = func("lt", ref("priority"), value(10));
		const orderBy: SubsetDemand["orderBy"] = [
			{
				expression: ref("priority"),
				compareOptions: { direction: "desc", nulls: "last" },
			},
		];
		const demand: SubsetDemand = {
			where,
			orderBy,
			limit: 50,
			offset: 100,
			cursor: { whereCurrent, whereFrom, lastKey: "customer-1" },
		};
		const reads = subsetReads(demand);
		expect(reads).toEqual([
			{ where: func("and", where, whereCurrent), orderBy },
			{ where: func("and", where, whereFrom), orderBy, limit: 50 },
		]);
		expect(demand).toHaveProperty("offset", 100);
		expect(demand.cursor?.whereCurrent).toBe(whereCurrent);
	});

	it("preserves TanStack's Date boundary interval and nullish continuation", () => {
		const date = new Date("2026-12-01T00:00:00.123Z");
		const whereCurrent = func(
			"and",
			func("gte", ref("createdAt"), value(date)),
			func("lt", ref("createdAt"), value(new Date(+date + 1))),
		);
		const whereFrom = func(
			"or",
			func("gt", ref("createdAt"), value(date)),
			func("isNull", ref("createdAt")),
			func("isUndefined", ref("createdAt")),
		);
		expect(
			subsetReads({ cursor: { whereCurrent, whereFrom }, limit: 0 }),
		).toEqual([{ where: whereCurrent }, { where: whereFrom, limit: 0 }]);
	});

	it("retains empty demand as one complete read", () => {
		expect(subsetReads({})).toEqual([{}]);
	});
});
