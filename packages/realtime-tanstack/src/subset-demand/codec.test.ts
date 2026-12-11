import { IR } from "@tanstack/db";
import { describe, expect, it } from "vitest";

import { decodeSubsetDemand, encodeSubsetDemand } from "./codec.js";
import type { SubsetDemand } from "./types.js";

const ref = (name: string) => new IR.PropRef([name]);
const value = <T>(literal: T) => new IR.Value(literal);
const func = (name: string, args: IR.BasicExpression[]) =>
	new IR.Func<boolean>(name, args);
const wire = (demand: unknown) => ({ version: 1, demand });

describe("TanStack semantic demand transport", () => {
	it("restores native IR, Date and bigint across a real JSON transport", () => {
		const date = new Date("2026-12-01T19:00:00.123Z");
		const native: SubsetDemand = {
			where: func("and", [
				func("gte", [ref("createdAt"), value(date)]),
				func("in", [ref("id"), value([9007199254740993n, null])]),
			]),
			orderBy: [
				{
					expression: ref("createdAt"),
					compareOptions: {
						direction: "desc",
						nulls: "last",
						stringSort: "lexical",
					},
				},
			],
			limit: 50,
			offset: 0,
			cursor: {
				whereCurrent: func("and", [
					func("gte", [ref("createdAt"), value(date)]),
					func("lt", [
						ref("createdAt"),
						value(new Date(date.getTime() + 1)),
					]),
				]),
				whereFrom: func("gt", [ref("createdAt"), value(date)]),
				lastKey: "customer-42",
			},
		};
		const local = {
			...native,
			signal: new AbortController().signal,
			refetch: true,
			subscription: {
				transport: () => {
					throw new Error("not request data");
				},
			},
		};
		const encoded = encodeSubsetDemand(local);
		expect(Object.keys(encoded.demand).sort()).toEqual([
			"cursor",
			"limit",
			"offset",
			"orderBy",
			"where",
		]);
		const decoded = decodeSubsetDemand(JSON.parse(JSON.stringify(encoded)));
		expect(decoded).toEqual(native);
		expect(decoded.where).toBeInstanceOf(IR.Func);
		if (decoded.where?.type !== "func")
			throw new Error("expected function");
		expect(decoded.where.args[0]).toBeInstanceOf(IR.Func);
		const first = decoded.where.args[0];
		if (first?.type !== "func") throw new Error("expected comparison");
		expect(first.args[0]).toBeInstanceOf(IR.PropRef);
		expect(first.args[1]).toBeInstanceOf(IR.Value);
		if (first.args[1]?.type !== "val")
			throw new Error("expected Date value");
		expect(first.args[1].value).toBeInstanceOf(Date);
	});

	it("keeps absent options, an empty ordering, zero bounds and numeric keys distinct", () => {
		for (const demand of [
			{},
			{ orderBy: [], limit: 0, offset: 0 },
			{
				cursor: {
					whereFrom: value(true),
					whereCurrent: value(false),
					lastKey: 0,
				},
			},
		]) {
			expect(
				decodeSubsetDemand(
					JSON.parse(JSON.stringify(encodeSubsetDemand(demand))),
				),
			).toEqual(demand);
		}
	});

	it("preserves declared comparison data for subsequent compiler validation", () => {
		const demand: SubsetDemand = {
			orderBy: [
				{
					expression: ref("name"),
					compareOptions: {
						direction: "asc",
						nulls: "first",
						stringSort: "locale",
						locale: "en-US",
						localeOptions: {
							numeric: true,
							sensitivity: "base",
							caseFirst: "upper",
						},
					},
				},
			],
		};
		expect(
			decodeSubsetDemand(
				JSON.parse(JSON.stringify(encodeSubsetDemand(demand))),
			),
		).toEqual(demand);
	});

	it("refuses custom comparators and foreign source qualification", () => {
		expect(() =>
			encodeSubsetDemand({
				orderBy: [
					{
						expression: ref("name"),
						compareOptions: {
							direction: "asc",
							nulls: "last",
							stringSort: "custom",
							compare: (a, b) => a.localeCompare(b),
						},
					},
				],
			}),
		).toThrow();
		expect(() =>
			encodeSubsetDemand({
				where: new IR.PropRef(["other", "id"], "other"),
			}),
		).toThrow("normalized");
	});

	it.each([
		null,
		{},
		{ version: 2, demand: {} },
		{ version: 1, demand: {}, sql: "unexpected" },
		wire({ where: null }),
		wire({ where: { type: "aggregate", name: "count" } }),
		wire({ where: { type: "ref", path: [] } }),
		wire({ where: { type: "ref", path: [1] } }),
		wire({ where: { type: "val" } }),
		wire({
			where: { type: "val", value: { type: "date", value: "invalid" } },
		}),
		wire({ where: { type: "func", name: "and", args: {} } }),
		wire({ where: { type: "func", name: "", args: [] } }),
		wire({ where: { type: "ref", path: ["id"], sql: "unexpected" } }),
		wire({ limit: -1 }),
		wire({ limit: Infinity }),
		wire({ offset: 0.5 }),
		wire({ cursor: { whereCurrent: { type: "val", value: true } } }),
		wire({
			orderBy: [
				{
					expression: { type: "ref", path: ["id"] },
					compareOptions: { direction: "sideways", nulls: "first" },
				},
			],
		}),
		wire({ subscription: {} }),
		wire({ refetch: true }),
	])("validates untrusted wire structure before policy evaluation: %j", (payload) => {
		expect(() => decodeSubsetDemand(payload)).toThrow();
	});

	it("bounds aggregate work, recursion, cycles and list allocation", () => {
		const cycle = func("not", []);
		cycle.args.push(cycle);
		expect(() => encodeSubsetDemand({ where: cycle })).toThrow("depth");
		const encodedCycle = {
			type: "func",
			name: "not",
			args: [] as unknown[],
		};
		encodedCycle.args.push(encodedCycle);
		expect(() => decodeSubsetDemand(wire({ where: encodedCycle }))).toThrow(
			"depth",
		);
		expect(() =>
			decodeSubsetDemand(wire({ orderBy: new Array(20_001) })),
		).toThrow("list size");
		expect(() =>
			encodeSubsetDemand({
				where: func("in", [
					ref("id"),
					value(["a".repeat(100_000), "b".repeat(100_000)]),
				]),
			}),
		).toThrow("exceeds");
	});
});
