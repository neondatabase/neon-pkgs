import { type Context, Hono } from "hono";
import { hc, type InferRequestType } from "hono/client";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
	createQuerySealer,
	type NonEmptyArray,
	type SealedLiveQuery,
	type SealedSubset,
} from "./client.js";
import { honoQueryHandler } from "./hono.js";
import { createQueryHandler, createRealtime, rawSql } from "./server.js";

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

describe("Hono query sealing", () => {
	it("preserves demand and live-row types through authenticated Hono RPC", async () => {
		const authenticate = vi.fn();
		const app = new Hono().post(
			"/customers",
			honoQueryHandler(async (c) => {
				authenticate(c.req.header("Authorization"));
				return createQueryHandler(query, {
					async sealSubset(demand: Demand) {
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
			}),
		);
		const api = hc<typeof app>("http://local", {
			fetch: app.request,
			headers: () => ({ Authorization: "Bearer application-token" }),
		});
		type SealRequest = InferRequestType<typeof api.customers.$post>["json"];
		const sealer = createQuerySealer(
			async (body: SealRequest, { signal }) => {
				const response = await api.customers.$post(
					{ json: body },
					{ init: { signal } },
				);
				if (!response.ok) throw new Error("Could not seal request");
				return response.json();
			},
		);
		const parent = await sealer.seal();
		const subsets = await sealer.sealSubset({
			demand: { after: 42, limit: 50 },
		});
		expectTypeOf(parent).toEqualTypeOf<SealedLiveQuery<Row>>();
		expectTypeOf(subsets).toEqualTypeOf<NonEmptyArray<SealedSubset<Row>>>();
		expectTypeOf<
			Parameters<typeof sealer.sealSubset>[0]["demand"]
		>().toEqualTypeOf<Demand>();
		expect(authenticate.mock.calls).toEqual([
			["Bearer application-token"],
			["Bearer application-token"],
		]);
		expect(subsets[0].parentQueryFingerprint).toBe(parent.queryFingerprint);
	});

	it("exposes parent-only endpoints without requiring a subset callback", async () => {
		const app = new Hono().post(
			"/customers",
			honoQueryHandler(() => createQueryHandler(query)),
		);
		const api = hc<typeof app>("http://local", { fetch: app.request });
		type SealRequest = InferRequestType<typeof api.customers.$post>["json"];
		const sealer = createQuerySealer(async (body: SealRequest) => {
			const response = await api.customers.$post({ json: body });
			if (!response.ok) throw new Error("Could not seal query");
			return response.json();
		});
		expectTypeOf<
			Parameters<typeof sealer.sealSubset>[0]["demand"]
		>().toEqualTypeOf<never>();
		expectTypeOf(await sealer.seal()).toEqualTypeOf<SealedLiveQuery<Row>>();
		const response = await app.request("/customers", {
			method: "POST",
			body: JSON.stringify({ type: "subset", demand: {} }),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "SUBSETS_NOT_SUPPORTED" },
		});
	});

	it.each([
		"not JSON",
		"null",
		'{"type":"query","unexpected":true}',
	])("returns a typed 400 for malformed input: %s", async (body) => {
		const seal = vi.fn(query.seal);
		const app = new Hono().post(
			"/customers",
			honoQueryHandler(() => createQueryHandler({ seal })),
		);
		const response = await app.request("/customers", {
			method: "POST",
			body,
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "INVALID_QUERY_REQUEST" },
		});
		expect(seal).not.toHaveBeenCalled();
	});

	it("retains framework context and leaves policy errors to application error handling", async () => {
		type AuthEnv = { Variables: { userId: string } };
		const rejection = new Error("Application policy denied");
		const onError = vi.fn(
			(_error: Error) => new Response("denied", { status: 403 }),
		);
		const app = new Hono<AuthEnv>()
			.use("*", async (c, next) => {
				c.set("userId", "alice");
				await next();
			})
			.onError(onError)
			.post(
				"/customers",
				honoQueryHandler((c: Context<AuthEnv>) => {
					expectTypeOf(c.get("userId")).toEqualTypeOf<string>();
					expect(c.get("userId")).toBe("alice");
					return createQueryHandler(query, {
						sealSubset: async () => {
							throw rejection;
						},
					});
				}),
			);
		const response = await app.request("/customers", {
			method: "POST",
			body: '{"type":"subset","demand":{}}',
		});
		expect(response.status).toBe(403);
		expect(await response.text()).toBe("denied");
		expect(onError.mock.calls[0]?.[0]).toBe(rejection);
	});
});
