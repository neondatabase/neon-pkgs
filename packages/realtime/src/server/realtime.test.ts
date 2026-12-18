import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { defined } from "../defined.test-helpers.js";
import type { RealtimeAdapterSource as PublicRealtimeAdapterSource } from "../server.js";
import {
	createRealtime,
	pgParam,
	type RawSqlQuery,
	type RealtimeAdapter,
	type RealtimeSubsetContext,
	type RealtimeSubsetTypes,
	rawSql,
	type SealedLiveQuery,
	type SealedSubset,
} from "./realtime.js";

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const SECRET = encodeSecret(KEY);
interface MessageRow {
	readonly id: number;
	readonly body: string;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Realtime backend SDK", () => {
	it("keeps native subset construction optional for custom adapters", async () => {
		const realtime = createRealtime<object>({
			secret: SECRET,
			db: "app",
			adapter: { prepare: () => ({ sql: "SELECT 1", parameters: [] }) },
		});
		const query = realtime.query({});
		const javascriptQuery = query as unknown as {
			sealSubset(callback: () => unknown): Promise<unknown>;
		};
		await expect(
			javascriptQuery.sealSubset(() => rawSql("SELECT * FROM __parent")),
		).rejects.toThrow("does not provide subset callback builders");
		await expect(
			query.sealSubset(rawSql("SELECT * FROM __parent")),
		).resolves.toHaveProperty("capability");
	});

	it("creates a fresh native subset builder for each callback", async () => {
		interface ContextTypes extends RealtimeSubsetTypes {
			readonly context: RealtimeSubsetContext<
				{ name: string },
				{ position: number },
				{ id: string }
			>;
		}
		const createQuery = vi.fn(() => ({ position: 0 }));
		const create = vi.fn(() => ({
			source: { name: "__parent" },
			fields: { id: "id" },
			createQuery,
		}));
		const adapter: RealtimeAdapter<object, ContextTypes> = {
			prepare: () => ({ sql: "SELECT id FROM messages", parameters: [] }),
			subsets: { create },
		};
		const query = createRealtime({
			secret: SECRET,
			db: "app",
			adapter,
		}).query({});
		await query.sealSubset((subsetQuery, fields) => {
			subsetQuery.position = 7;
			return rawSql(`SELECT * FROM __parent WHERE ${fields.id} > $1`, [
				subsetQuery.position,
			]);
		});
		await query.sealSubset((subsetQuery) => {
			expect(subsetQuery.position).toBe(0);
			return rawSql("SELECT * FROM __parent");
		});
		expect(query.source.name).toBe("__parent");
		expect(create).toHaveBeenCalledOnce();
		expect(createQuery).toHaveBeenCalledTimes(2);
	});

	it("leaves subset relation enforcement to the backend", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = realtime.query(messagesByOwner("alice"));
		const subset = await query.sealSubset(
			rawSql("SELECT id FROM another_relation"),
		);
		expect(await capabilityClaims(subset.capability)).toMatchObject({
			purpose: "read_subset",
			sql: "SELECT id FROM another_relation",
		});
	});

	it("seals subsets against the captured raw parent with independent bindings", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = realtime.query(messagesByOwner("alice"));
		const parent = await query.seal();
		const subset = await query.sealSubset(
			rawSql(
				"SELECT * FROM __parent WHERE id > $1 ORDER BY id LIMIT $2",
				[7, 50],
			),
		);
		expectTypeOf(parent).toEqualTypeOf<SealedLiveQuery<MessageRow>>();
		expectTypeOf(subset).toEqualTypeOf<SealedSubset<MessageRow>>();
		expect(subset.parentQueryFingerprint).toBe(parent.queryFingerprint);
		expect(await capabilityClaims(subset.capability)).toMatchObject({
			purpose: "read_subset",
			database: "app",
			parent: {
				query_fingerprint: parent.queryFingerprint,
				parameters: [{ type_oid: 0, value: "YWxpY2U=" }],
			},
			sql: "SELECT * FROM __parent WHERE id > $1 ORDER BY id LIMIT $2",
			parameters: [
				{ type_oid: 0, value: "Nw==" },
				{ type_oid: 0, value: "NTA=" },
			],
		});
		expect(JSON.parse(JSON.stringify(subset))).toEqual(subset);
		expect(Object.isFrozen(query)).toBe(true);
		expect(Object.isFrozen(subset)).toBe(true);
	});

	it("captures adapter-owned parent SQL and values before they can change", async () => {
		const prepared = {
			sql: "SELECT id, body FROM messages WHERE owner = $1",
			parameters: [{ typeOid: 0, value: "alice" }],
		};
		const prepare = vi.fn(() => prepared);
		const realtime = createRealtime<object>({
			secret: SECRET,
			db: "app",
			adapter: { prepare },
		});
		const query = realtime.query({});
		prepared.sql = "SELECT id, body FROM messages";
		defined(prepared.parameters[0]).value = "bob";
		const first = await query.seal();
		const second = await query.seal();
		const subset = await query.sealSubset(
			rawSql("SELECT * FROM __parent LIMIT $1", [5]),
		);
		expect(prepare).toHaveBeenCalledOnce();
		expect(first.queryFingerprint).toBe(second.queryFingerprint);
		expect(first.capability).not.toBe(second.capability);
		expect(await capabilityClaims(subset.capability)).toMatchObject({
			parent: {
				sql: "SELECT id, body FROM messages WHERE owner = $1",
				parameters: [{ type_oid: 0, value: "YWxpY2U=" }],
			},
		});
	});

	it("keeps existing direct sealing equivalent to sealing a parent handle", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_123);
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const definition = messagesByOwner("alice");
		const direct = await realtime.seal({ query: definition });
		const handle = await realtime.query(definition).seal();
		expect(handle.queryFingerprint).toBe(direct.queryFingerprint);
		expect(await capabilityClaims(handle.capability)).toEqual(
			await capabilityClaims(direct.capability),
		);
	});

	it("exports the bounded adapter source type", () => {
		expectTypeOf<PublicRealtimeAdapterSource>().toEqualTypeOf<
			"drizzle" | "kysely" | "custom"
		>();
	});

	it("seals a typed raw SQL query without an adapter or network request", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = messagesByOwner("alice");

		const sealedQuery = await realtime.seal({ query });

		expectTypeOf(sealedQuery).toEqualTypeOf<SealedLiveQuery<MessageRow>>();
		expect(sealedQuery).toMatchObject({
			capability: expect.any(String),
			expiresAt: expect.any(Number),
			queryFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			v: 2,
			database: "app",
			error_details: "safe",
			issuer: {
				sdk: "javascript",
				release_line: "0.2",
				query_source: "raw_sql",
			},
			parameters: [{ type_oid: 0, value: "YWxpY2U=" }],
		});
		expect(fetch).not.toHaveBeenCalled();
		expectTypeOf<Parameters<typeof realtime.seal>[0]>().not.toHaveProperty(
			"params",
		);
	});

	it("requests full error details only when debug mode is enabled", async () => {
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			debugMode: true,
		});

		const sealedQuery = await realtime.seal({
			query: messagesByOwner("alice"),
		});

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			error_details: "full",
		});
	});

	it("uses stable query fingerprints but fresh capabilities", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const first = await realtime.seal({
			query: messagesByOwner("alice"),
		});
		const repeated = await realtime.seal({
			query: messagesByOwner("alice"),
		});
		const changed = await realtime.seal({
			query: messagesByOwner("bob"),
		});

		expect(first.queryFingerprint).toBe(repeated.queryFingerprint);
		expect(first.capability).not.toBe(repeated.capability);
		expect(first.queryFingerprint).not.toBe(changed.queryFingerprint);
	});

	it("supports raw SQL without bind parameters", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = rawSql<MessageRow>("select id, body from messages");

		await expect(realtime.seal({ query })).resolves.toMatchObject({
			capability: expect.any(String),
		});
	});

	it("encodes JavaScript null as PostgreSQL NULL", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = rawSql<{ readonly value: string | null }>(
			"select $1::text as value",
			[null],
		);

		const sealedQuery = await realtime.seal({ query });

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			parameters: [{ type_oid: 0, value: null }],
		});
	});

	it("includes explicit raw parameter OIDs in the capability", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = rawSql<{ readonly id: string }>("select $1::uuid as id", [
			pgParam.text("uuid", "8ea9c0cc-6bf1-4d30-b85f-8415106215cf"),
		]);

		const sealedQuery = await realtime.seal({ query });

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			parameters: [
				{
					type_oid: 2950,
					value: "OGVhOWMwY2MtNmJmMS00ZDMwLWI4NWYtODQxNTEwNjIxNWNm",
				},
			],
		});
	});

	it("always accepts branded raw SQL alongside a configured adapter", async () => {
		interface AdapterQuery {
			readonly owner: string;
		}
		const prepare = vi.fn((query: AdapterQuery) =>
			messagesByOwner(query.owner),
		);
		const realtime = createRealtime<AdapterQuery>({
			secret: SECRET,
			db: "app",
			adapter: { prepare },
		});

		const adapterSealedQuery = await realtime.seal({
			query: { owner: "adapter" },
		});
		const rawSealedQuery = await realtime.seal({
			query: messagesByOwner("raw"),
		});

		expectTypeOf(rawSealedQuery).toEqualTypeOf<
			SealedLiveQuery<MessageRow>
		>();
		expect(prepare).toHaveBeenCalledOnce();
		expect(prepare).toHaveBeenCalledWith({ owner: "adapter" });
		expect(
			await capabilityClaims(adapterSealedQuery.capability),
		).toMatchObject({
			issuer: { query_source: "custom" },
		});
		expect(await capabilityClaims(rawSealedQuery.capability)).toMatchObject(
			{
				issuer: { query_source: "raw_sql" },
			},
		);
	});

	it("records a configured adapter's bounded query source", async () => {
		const realtime = createRealtime<object>({
			secret: SECRET,
			db: "app",
			adapter: {
				querySource: "drizzle",
				prepare: () => ({ sql: "select 1", parameters: [] }),
			},
		});

		const sealedQuery = await realtime.seal({ query: {} });

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			issuer: { query_source: "drizzle" },
		});
	});

	it("normalizes an invalid runtime adapter source to custom", async () => {
		const adapter = {
			querySource: "prisma",
			prepare: () => ({ sql: "select 1", parameters: [] }),
		} as unknown as RealtimeAdapter<object>;
		const realtime = createRealtime<object>({
			secret: SECRET,
			db: "app",
			adapter,
		});

		const sealedQuery = await realtime.seal({ query: {} });

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			issuer: { query_source: "custom" },
		});
	});

	it("snapshots caller-owned raw parameter arrays", () => {
		const parameters = ["alice", null] as (string | null)[];
		const query = rawSql<MessageRow>(
			"select id, body from messages where owner = $1 and note is not distinct from $2",
			parameters,
		);
		parameters.length = 0;

		expect(query.parameters[0]).toEqual({ typeOid: 0, value: "alice" });
		expect(query.parameters[1]).toEqual({ typeOid: 0, value: null });
	});

	it("leaves raw SQL validation to the Realtime proxy", async () => {
		const realtime = createRealtime({ secret: SECRET, db: "app" });
		const query = rawSql<MessageRow>("delete from messages;");

		const sealedQuery = await realtime.seal({ query });

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			sql: "delete from messages;",
		});
	});

	it("leaves adapter output validation to the Realtime proxy", async () => {
		const realtime = createRealtime<object>({
			secret: SECRET,
			db: "app",
			adapter: {
				prepare: () => ({
					sql: "select $1",
					parameters: [{ typeOid: -1, value: "7" }],
				}),
			},
		});

		const sealedQuery = await realtime.seal({ query: {} });

		expect(await capabilityClaims(sealedQuery.capability)).toMatchObject({
			parameters: [{ type_oid: -1, value: "Nw==" }],
		});
	});

	it("requires a valid opaque Realtime secret", () => {
		for (const secret of [
			"",
			"server-secret",
			`${SECRET}=`,
			`+${SECRET.slice(1)}`,
		]) {
			expect(() => createRealtime({ secret, db: "app" })).toThrow(
				"Invalid Realtime secret",
			);
		}
	});
});

function messagesByOwner(owner: string): RawSqlQuery<MessageRow> {
	return rawSql<MessageRow>(
		"select id, body from messages where owner = $1",
		[owner],
	);
}

async function capabilityClaims(
	capability: string,
): Promise<Record<string, unknown>> {
	const [
		encodedHeader,
		encryptedKey,
		encodedIv,
		encodedCiphertext,
		encodedTag,
	] = capability.split(".");
	expect(encryptedKey).toBe("");
	const header = defined(encodedHeader);
	const iv = defined(encodedIv);
	const ciphertext = defined(encodedCiphertext);
	const tag = defined(encodedTag);
	const key = await crypto.subtle.importKey(
		"raw",
		bufferSource(KEY),
		"AES-GCM",
		false,
		["decrypt"],
	);
	const plaintext = await crypto.subtle.decrypt(
		{
			name: "AES-GCM",
			iv: bufferSource(base64UrlDecode(iv)),
			additionalData: bufferSource(new TextEncoder().encode(header)),
			tagLength: 128,
		},
		key,
		bufferSource(concat(base64UrlDecode(ciphertext), base64UrlDecode(tag))),
	);
	return JSON.parse(new TextDecoder().decode(plaintext));
}

function encodeSecret(key: Uint8Array): string {
	return `nrt_live_1${base64Url(key)}`;
}

function base64UrlDecode(value: string): Uint8Array {
	const standard = value.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function base64Url(value: Uint8Array): string {
	let binary = "";
	for (const byte of value) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
	const output = new Uint8Array(
		parts.reduce((size, part) => size + part.length, 0),
	);
	let offset = 0;
	for (const part of parts) {
		output.set(part, offset);
		offset += part.length;
	}
	return output;
}

function bufferSource(value: Uint8Array): ArrayBuffer {
	return new Uint8Array(value).buffer;
}
