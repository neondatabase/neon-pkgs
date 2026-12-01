import {
	createQueryHandler,
	createRealtime,
	type QueryHandler,
	rawSql,
} from "@neon/realtime/server";
import { IR } from "@tanstack/db";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { createSubsetSealer } from "./server.js";
import { encodeSubsetDemand } from "./subset-demand/codec.js";
import type { SerializedSubsetDemand } from "./subset-demand/types.js";

const ref = (name: string) => new IR.PropRef([name]);
const val = <T>(value: T) => new IR.Value(value);
const func = (name: string, ...args: IR.BasicExpression[]) =>
	new IR.Func<boolean>(name, args);
const payload = (where: IR.BasicExpression<boolean>) =>
	encodeSubsetDemand({ where });

function fixture() {
	const realtime = createRealtime({
		db: "test",
		secret: `nrt_live_1${Buffer.alloc(32).toString("base64url")}`,
	});
	const parent = realtime.query(
		rawSql<{ id: number; name: string }>(
			"SELECT id, label AS name FROM customers WHERE tenant = $1",
			["tenant-1"],
		),
	);
	const sealSubset = vi.fn(parent.sealSubset);
	const query = { ...parent, sealSubset };
	return { query, sealSubset };
}

describe("TanStack server subset sealer", () => {
	it("retains demand and parent row types for shared endpoint adapters", async () => {
		const { query } = fixture();
		const seal = createSubsetSealer(query);
		const handle = createQueryHandler(query, { sealSubset: seal });
		expectTypeOf(handle).toEqualTypeOf<
			QueryHandler<{ id: number; name: string }, SerializedSubsetDemand>
		>();
		expect(await handle({ type: "query" })).toHaveProperty("capability");
		expect(
			await handle({
				type: "subset",
				demand: encodeSubsetDemand({ limit: 1 }),
			}),
		).toHaveLength(1);
	});
	it("seals validated demand against the captured authorized parent", async () => {
		const { query, sealSubset } = fixture();
		const validate = vi.fn();
		const seal = createSubsetSealer(query, { validate });
		const grants = await seal(
			payload(func("eq", ref("name"), val("O'Reilly"))),
		);
		expect(grants).toHaveLength(1);
		expect(validate).toHaveBeenCalledOnce();
		expect(sealSubset).toHaveBeenCalledOnce();
		const read = sealSubset.mock.calls[0]?.[0];
		if (!read) throw new Error("expected a sealed read");
		if (typeof read === "function")
			throw new Error("expected concrete read");
		expect(read.sql).not.toContain("O'Reilly");
		expect(read.parameters?.map((parameter) => parameter.value)).toContain(
			"O'Reilly",
		);
	});

	it("does not seal until an asynchronous policy check succeeds", async () => {
		const { query, sealSubset } = fixture();
		let finish!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const seal = createSubsetSealer(query, { validate: () => pending });
		const result = seal(encodeSubsetDemand({ limit: 50 }));
		expect(sealSubset).not.toHaveBeenCalled();
		finish();
		await result;
		expect(sealSubset).toHaveBeenCalledOnce();
	});

	it("rejects malformed and unsupported demand before application code or sealing", async () => {
		const { query, sealSubset } = fixture();
		const validate = vi.fn();
		const seal = createSubsetSealer(query, { validate });
		for (const input of [
			null,
			{ version: 2, demand: {} },
			{ version: 1, demand: { limit: -1 } },
			payload(func("pg_sleep", val(10))),
			payload(func("eq", ref("id"))),
			encodeSubsetDemand({
				orderBy: [
					{
						expression: ref("name"),
						compareOptions: {
							direction: "asc",
							nulls: "last",
							stringSort: "locale",
							locale: "de",
						},
					},
				],
			}),
		]) {
			await expect(seal(input)).rejects.toThrow();
		}
		expect(validate).not.toHaveBeenCalled();
		expect(sealSubset).not.toHaveBeenCalled();
	});

	it("propagates policy errors without issuing a grant", async () => {
		const { query, sealSubset } = fixture();
		const denied = new Error("Requested limit exceeds 100");
		const seal = createSubsetSealer(query, {
			validate(demand) {
				if (demand.limit !== undefined && demand.limit > 100)
					throw denied;
			},
		});
		await expect(seal(encodeSubsetDemand({ limit: 101 }))).rejects.toBe(
			denied,
		);
		expect(sealSubset).not.toHaveBeenCalled();
	});

	it("gives policy hooks native Date and bigint literals without allowing a rewrite", async () => {
		const { query, sealSubset } = fixture();
		const date = new Date("2026-12-01T00:00:00Z");
		const where = func(
			"and",
			func("gte", ref("created"), val(date)),
			func("in", ref("id"), val([1n, 2n, null])),
		);
		const seal = createSubsetSealer(query, {
			validate(demand) {
				expect(demand.where).toEqual(where);
				if (
					demand.where?.type !== "func" ||
					demand.where.args[0]?.type !== "func"
				)
					throw new Error("expected native IR");
				const literal = demand.where.args[0].args[1];
				if (literal?.type !== "val" || !(literal.value instanceof Date))
					throw new Error("expected Date");
				literal.value.setTime(0);
			},
		});
		await seal(payload(where));
		const read = sealSubset.mock.calls[0]?.[0];
		if (!read) throw new Error("expected a sealed read");
		if (typeof read === "function")
			throw new Error("expected concrete read");
		expect(read.parameters?.[0]?.value).toBe(String(date.getTime()));
	});

	it("seals all cursor ties and the limited continuation as separate reads", async () => {
		const { query, sealSubset } = fixture();
		const grants = await createSubsetSealer(query)(
			encodeSubsetDemand({
				where: func("gt", ref("id"), val(0)),
				limit: 50,
				offset: 1_000,
				cursor: {
					whereCurrent: func("eq", ref("id"), val(7)),
					whereFrom: func("gt", ref("id"), val(7)),
				},
			}),
		);
		expect(grants).toHaveLength(2);
		const reads = sealSubset.mock.calls.map(([read]) => {
			if (typeof read === "function")
				throw new Error("expected concrete read");
			return read;
		});
		expect(reads[0]?.sql).not.toContain("LIMIT");
		expect(reads[1]?.sql).toContain("LIMIT");
		expect(reads.every((read) => !read.sql.includes("OFFSET"))).toBe(true);
	});
});
