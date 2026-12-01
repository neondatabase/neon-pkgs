import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
	createQuerySealer,
	type NonEmptyArray,
	type QuerySealingRequest,
	type SealedLiveQuery,
	type SealedSubset,
} from "../client.js";
import { createRealtime, rawSql } from "../server.js";
import {
	createQueryHandler,
	type QueryHandler,
	QueryRequestError,
	type QuerySubsetSealer,
} from "./query-handler.js";

interface Row {
	readonly id: number;
	readonly createdAt: Date;
}
interface Demand {
	readonly after: number;
	readonly limit: number;
}

const realtime = createRealtime({
	secret: `nrt_live_1${Buffer.alloc(32, 7).toString("base64url")}`,
	db: "app",
});
const query = realtime.query(
	rawSql<Row>("SELECT id, created_at FROM messages"),
);

describe("shared sealing helpers", () => {
	it("round trips both envelopes with application-owned serialization and policy", async () => {
		const validate = vi.fn();
		const handle = createQueryHandler(query, {
			async sealSubset(demand: Demand) {
				validate(demand);
				return [
					await query.sealSubset(
						rawSql(
							"SELECT * FROM __parent WHERE id > $1 LIMIT $2",
							[demand.after, demand.limit],
						),
					),
				];
			},
		});
		const transport = vi.fn(async (body: QuerySealingRequest<Demand>) => {
			const response = await handle(JSON.parse(JSON.stringify(body)));
			// The transport can preserve its response type without serializing Row.
			return JSON.parse(JSON.stringify(response)) as typeof response;
		});
		const sealer = createQuerySealer(transport);
		const parent = await sealer.seal();
		const subsets = await sealer.sealSubset({
			demand: { after: 42, limit: 50 },
		});
		expectTypeOf(parent).toEqualTypeOf<SealedLiveQuery<Row>>();
		expectTypeOf(subsets).toEqualTypeOf<NonEmptyArray<SealedSubset<Row>>>();
		expect(transport.mock.calls.map(([body]) => body)).toEqual([
			{ type: "query" },
			{ type: "subset", demand: { after: 42, limit: 50 } },
		]);
		expect(validate).toHaveBeenCalledExactlyOnceWith({
			after: 42,
			limit: 50,
		});
		expect(subsets[0].parentQueryFingerprint).toBe(parent.queryFingerprint);
	});

	it("retains an integration's serialized input when it validates unknown data", () => {
		const integrationSealer: QuerySubsetSealer<Row, Demand> = Object.assign(
			async (
				_demand: unknown,
			): Promise<NonEmptyArray<SealedSubset<Row>>> => [
				await query.sealSubset(rawSql("SELECT * FROM __parent")),
			],
			{} as { readonly __demand?: Demand },
		);
		const handle = createQueryHandler(query, {
			sealSubset: integrationSealer,
		});
		expectTypeOf(handle).toEqualTypeOf<QueryHandler<Row, Demand>>();
	});

	it.each([
		null,
		[],
		"query",
		{},
		{ type: "other" },
		{ type: "subset" },
		{ type: "query", demand: {} },
		{ type: "subset", demand: {}, sql: "ignored" },
	])("rejects malformed envelopes before issuing a grant: %j", async (body) => {
		const seal = vi.fn(query.seal);
		const sealSubset = vi.fn(
			async () =>
				[
					await query.sealSubset(rawSql("SELECT * FROM __parent")),
				] as const,
		);
		await expect(
			createQueryHandler({ seal }, { sealSubset })(body),
		).rejects.toMatchObject({
			code: "INVALID_QUERY_REQUEST",
		});
		expect(seal).not.toHaveBeenCalled();
		expect(sealSubset).not.toHaveBeenCalled();
	});

	it("supports parent-only endpoints and clearly rejects subset requests", async () => {
		const handle = createQueryHandler(query);
		expectTypeOf(handle).toEqualTypeOf<QueryHandler<Row, never>>();
		await expect(handle({ type: "query" })).resolves.toHaveProperty(
			"queryFingerprint",
		);
		await expect(
			handle({ type: "subset", demand: null }),
		).rejects.toBeInstanceOf(QueryRequestError);
		await expect(
			handle({ type: "subset", demand: null }),
		).rejects.toMatchObject({ code: "SUBSETS_NOT_SUPPORTED" });
	});

	it("leaves demand validation and application errors to the configured sealer", async () => {
		const rejection = new Error("Requested limit exceeds 100");
		const sealSubset = vi.fn(async (demand: Demand) => {
			if (demand.limit > 100) throw rejection;
			return [
				await query.sealSubset(rawSql("SELECT * FROM __parent")),
			] as const;
		});
		const handle = createQueryHandler(query, { sealSubset });
		await expect(
			handle({ type: "subset", demand: { limit: 101, after: 0 } }),
		).rejects.toBe(rejection);
	});

	it("rejects an empty grant list returned by JavaScript application code", async () => {
		const handle = createQueryHandler(query, {
			// @ts-expect-error TypeScript also prevents empty grant lists.
			sealSubset: async () => [],
		});
		await expect(handle({ type: "subset", demand: null })).rejects.toThrow(
			"nonempty array",
		);
	});

	it("forwards demand unchanged and passes cancellation separately", async () => {
		const subsets = [
			await query.sealSubset(rawSql("SELECT * FROM __parent")),
		] as const;
		const transport = vi.fn(
			async (
				_body: QuerySealingRequest<Demand>,
				_options: { signal?: AbortSignal },
			) => subsets,
		);
		const sealer = createQuerySealer(transport);
		const demand = { after: 1, limit: 10 };
		const controller = new AbortController();
		await sealer.sealSubset({ demand, signal: controller.signal });
		expect(transport).toHaveBeenCalledExactlyOnceWith(
			{ type: "subset", demand },
			{ signal: controller.signal },
		);
		expect(transport.mock.calls[0]?.[0]).toHaveProperty("demand", demand);
	});

	it("does not start an already cancelled transport and rejects late responses", async () => {
		const controller = new AbortController();
		const reason = new Error("cancelled");
		const transport = vi.fn(async () => query.seal());
		const sealer = createQuerySealer(transport);
		controller.abort(reason);
		await expect(sealer.seal({ signal: controller.signal })).rejects.toBe(
			reason,
		);
		await expect(
			sealer.sealSubset({ demand: null, signal: controller.signal }),
		).rejects.toBe(reason);
		expect(transport).not.toHaveBeenCalled();
		const late = new AbortController();
		const lateSealer = createQuerySealer(async () => {
			late.abort(reason);
			return query.seal();
		});
		await expect(lateSealer.seal({ signal: late.signal })).rejects.toBe(
			reason,
		);
	});

	it("preserves application transport errors", async () => {
		const rejection = new Error("authentication expired");
		const sealer = createQuerySealer(async () => {
			throw rejection;
		});
		await expect(sealer.seal()).rejects.toBe(rejection);
		await expect(sealer.sealSubset({ demand: null })).rejects.toBe(
			rejection,
		);
	});

	it("detects a response for the wrong operation", async () => {
		const parent = await query.seal();
		const subset = await query.sealSubset(rawSql("SELECT * FROM __parent"));
		await expect(
			createQuerySealer(async () => [subset] as const).seal(),
		).rejects.toThrow("sealed parent query");
		await expect(
			createQuerySealer(async () => parent).sealSubset({ demand: null }),
		).rejects.toThrow("nonempty array");
	});
});
