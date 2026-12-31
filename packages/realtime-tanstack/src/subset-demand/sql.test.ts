import { readFileSync } from "node:fs";
import { IR } from "@tanstack/db";
import { describe, expect, it } from "vitest";

import { decodeSubsetDemand, encodeSubsetDemand } from "./codec.js";
import { compileSubsetRead } from "./sql.js";
import type { SubsetDemand } from "./types.js";

const ref = (name: string) => new IR.PropRef([name]);
const val = <T>(value: T) => new IR.Value(value);
const func = (name: string, ...args: IR.BasicExpression[]) =>
	new IR.Func<boolean>(name, args);
const compile = (demand: SubsetDemand) =>
	compileSubsetRead(decodeSubsetDemand(encodeSubsetDemand(demand)));

describe("TanStack subset SQL boundary", () => {
	const fixture = JSON.parse(
		readFileSync(
			new URL("../../fixtures/demand-conformance.json", import.meta.url),
			"utf8",
		),
	) as {
		cases: {
			label: string;
			payload: unknown;
			sql: string;
			parameters: unknown[];
		}[];
	};

	it.each(fixture.cases)("matches the pinned evaluator fixture: $label", ({
		payload,
		sql,
		parameters,
	}) => {
		const compiled = compileSubsetRead(decodeSubsetDemand(payload));
		expect({ sql: compiled.sql, parameters: compiled.parameters }).toEqual({
			sql,
			parameters,
		});
	});

	it.each([
		"\0",
		"\ud800",
		"\udfff",
		"\ud800x",
	])("rejects text PostgreSQL cannot represent: %j", (text) => {
		expect(() =>
			compile({ where: func("eq", ref("name"), val(text)) }),
		).toThrow();
		expect(() =>
			compile({ where: func("isUndefined", ref(text)) }),
		).toThrow();
	});

	it("rejects field names that PostgreSQL would silently truncate", () => {
		for (const text of ["x".repeat(64), "é".repeat(32)]) {
			expect(() =>
				compile({ where: func("isUndefined", ref(text)) }),
			).toThrow("field name");
		}
	});
	it("quotes parent aliases and binds every literal independently", () => {
		const field = 'label"; SELECT pg_sleep(10); --';
		const literal = "'); DROP TABLE customers; --";
		const read = compile({
			where: func("eq", ref(field), val(literal)),
			limit: 7,
		});
		expect(read.sql).toContain(
			'"__parent"."label""; SELECT pg_sleep(10); --"',
		);
		expect(read.sql).not.toContain(literal);
		expect(read.parameters).toEqual([
			{ typeOid: 0, value: literal },
			{ typeOid: 0, value: "7" },
		]);
	});

	it("emits native SQL and binds bigint, numeric and temporal literals", () => {
		const read = compile({
			where: func(
				"and",
				func("gt", ref("id"), val(9007199254740993n)),
				func("eq", ref("amount"), val(10)),
				func(
					"gte",
					ref("created"),
					val(new Date("2026-12-01T00:00:00Z")),
				),
			),
		});
		expect(read.sql).not.toContain("__neon_");
		expect(read.sql).toContain("::pg_catalog.numeric");
		expect(read.sql).toContain("::pg_catalog.float8");
		expect(read.sql).toContain("::pg_catalog.timestamptz");
		expect(read.parameters.map((parameter) => parameter.value)).toEqual([
			"9007199254740993",
			"10",
			"2026-12-01T00:00:00.000Z",
		]);
	});

	it("uses PostgreSQL's ordering and retains requested null placement", () => {
		const read = compile({
			orderBy: [
				{
					expression: ref("name"),
					compareOptions: {
						direction: "desc",
						nulls: "last",
						stringSort: "locale",
						locale: "de",
					},
				},
			],
			limit: 10,
		});
		expect(read.sql).toContain(
			'ORDER BY "__parent"."name" DESC NULLS LAST',
		);
		expect(read.sql).not.toContain("COLLATE");
	});

	it("lowers zero-argument concat to empty PostgreSQL text", () => {
		const read = compile({ where: func("eq", func("concat"), val("")) });
		expect(read.sql).toBe(
			"SELECT * FROM __parent WHERE ((''::pg_catalog.text) = ($1))",
		);
		expect(read.parameters).toEqual([{ typeOid: 0, value: "" }]);
	});

	it("returns zero for null text length", () => {
		for (const operand of [ref("name"), val(null)]) {
			const read = compile({
				where: func("eq", func("length", operand), val(0)),
			});
			expect(read.sql).toContain("COALESCE(pg_catalog.length(");
			expect(read.sql).toContain(
				operand.type === "ref"
					? 'pg_catalog.length("__parent"."name"), 0)'
					: "pg_catalog.length(NULL), 0)",
			);
		}
	});

	it("converts concat operands to text after preserving their scalar types", () => {
		const date = new Date("2026-12-01T00:00:00Z");
		const read = compile({
			where: func(
				"eq",
				func(
					"concat",
					ref("active"),
					val(true),
					val(false),
					val("x"),
					val(null),
					val(1.5),
					val(9007199254740993n),
					val(date),
				),
				val("expected"),
			),
		});
		for (const operand of [
			'"__parent"."active"',
			"$1::pg_catalog.bool",
			"$2::pg_catalog.bool",
			"$3",
			"NULL",
			"$4::pg_catalog.float8",
			"$5::pg_catalog.numeric",
			"$6::pg_catalog.timestamptz",
		]) {
			expect(read.sql).toContain(`(${operand})::pg_catalog.text`);
		}
		expect(read.parameters.map((parameter) => parameter.value)).toEqual([
			"true",
			"false",
			"x",
			"1.5",
			"9007199254740993",
			date.toISOString(),
			"expected",
		]);
	});

	it("infers string membership before its null test", () => {
		for (const right of [ref("tags"), val(["one", null])]) {
			const read = compile({ where: func("in", val("one"), right) });
			expect(read.sql).not.toContain("$1::pg_catalog.text");
			expect(read.sql.indexOf("COALESCE")).toBeLessThan(
				read.sql.indexOf("IS NULL"),
			);
		}
		for (const right of [val([]), val(null), val("not an array")]) {
			const read = compile({ where: func("in", val("one"), right) });
			expect(read.sql).toContain("$1::pg_catalog.text");
		}
	});

	it.each([
		"like",
		"ilike",
	])("keeps backslashes literal for %s patterns", (name) => {
		const read = compile({ where: func(name, ref("name"), val("one\\")) });
		expect(read.sql).toContain("ESCAPE ''");
		expect(read.parameters).toEqual([{ typeOid: 0, value: "one\\" }]);
	});

	it("retains three-valued membership with null entries and empty lists", () => {
		const matched = compile({
			where: func("not", func("in", ref("id"), val([1, null]))),
		});
		expect(matched.sql).toContain("CASE WHEN");
		expect(matched.sql).toContain("COALESCE");
		const empty = compile({ where: func("in", ref("id"), val([])) });
		expect(empty.sql).toContain("THEN NULL::pg_catalog.bool");
		expect(empty.sql).not.toContain("IN ()");
	});

	it.each([
		"array",
		"date",
		"datetime",
		"strftime",
		"pg_sleep",
		"__proto__",
		'eq") OR TRUE --',
	])("refuses unsupported IR function %s without interpolating its name", (name) => {
		expect(() => compile({ where: func(name, val(1), val(2)) })).toThrow(
			"Unsupported subset function",
		);
	});

	it("does not fold away an invalid reference under isUndefined", () => {
		expect(() =>
			compile({
				where: func("isUndefined", new IR.PropRef(["profile", "name"])),
			}),
		).toThrow();
	});

	it("rejects requests beyond the finite read parameter bound", () => {
		expect(() =>
			compile({
				where: func(
					"in",
					ref("id"),
					val(Array.from({ length: 257 }, (_, index) => index)),
				),
			}),
		).toThrow("parameter count");
	});
});
