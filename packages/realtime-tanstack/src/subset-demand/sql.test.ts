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

	it("preserves literal JS kinds for backend normalization", () => {
		const expressions = [
			val("10"),
			val(10),
			val(10n),
			val(false),
			val(null),
			val(new Date("2026-12-01T00:00:00Z")),
			val(-0),
			val([]),
		];
		const read = compile({
			where: func("eq", func("coalesce", ...expressions), val("x")),
		});
		for (const name of [
			"string",
			"number",
			"bigint",
			"boolean",
			"null",
			"date",
			"list",
		]) {
			expect(read.sql).toContain(`"__neon_tanstack_v1"."${name}"(`);
		}
		expect(read.parameters.map((parameter) => parameter.value)).toEqual([
			"10",
			"10",
			"10",
			"false",
			"1796083200000",
			"0",
			"x",
		]);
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
