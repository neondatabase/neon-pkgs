import {
	createRealtime,
	pgParam,
	type SealedLiveQuery,
	type SealedSubset,
} from "@neon/realtime/server";
import {
	CamelCasePlugin,
	Kysely,
	type KyselyPlugin,
	PostgresDialect,
	type PostgresPool,
	sql,
} from "kysely";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { kyselyAdapter } from "./index.js";

interface Database {
	messages: {
		id: number;
		channel_id: string;
		body: string;
		note: string | null;
		sent_at: Date;
		metadata: { readonly visible: boolean };
		labels: string[];
		payload: Uint8Array;
	};
}

interface CamelCaseDatabase {
	messageTable: {
		messageId: number;
		bodyText: string;
	};
}

const SECRET = "nrt_live_1BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

describe("Kysely query adapter", () => {
	it("builds typed subset callbacks over aliased parent output", async () => {
		const db = createDatabase<Database>();
		const adapter = kyselyAdapter();
		const prepare = vi.fn(adapter.prepare);
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			adapter: { ...adapter, prepare },
		});
		const parent = db
			.selectFrom("messages")
			.select(["id", "body as label", "sent_at"])
			.where("channel_id", "=", "private-channel");
		const query = realtime.query(parent);
		const subset = await query.sealSubset((subsetQuery) => {
			const checkTypes = () => {
				// @ts-expect-error the parent does not expose channel_id
				subsetQuery.where("channel_id", "=", "private-channel");
				// @ts-expect-error label is a string
				subsetQuery.where("label", "=", 7);
			};
			void checkTypes;
			return subsetQuery
				.where("label", "=", "hello")
				.orderBy("id")
				.limit(50);
		});
		expectTypeOf(subset).toEqualTypeOf<
			SealedSubset<{ id: number; label: string; sent_at: Date }>
		>();
		expect(prepare.mock.calls[1]?.[0]?.toOperationNode().kind).toBe(
			"SelectQueryNode",
		);
		expect(prepare.mock.results[1]?.value).toMatchObject({
			sql: 'select * from "__parent" as "__parent" where "label" = $1 order by "id" limit $2',
			parameters: [
				{ typeOid: 0, value: "hello" },
				{ typeOid: 0, value: "50" },
			],
		});
		await query.sealSubset(
			db.selectFrom(query.source).selectAll().where("id", ">", 7),
		);
		expect(prepare.mock.results[2]?.value.parameters).toEqual([
			{ typeOid: 0, value: "7" },
		]);
	});

	it("seals a concrete select while preserving its inferred row type", async () => {
		const db = createDatabase<Database>();
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			adapter: kyselyAdapter(),
		});
		const channelId = "general";
		const query = db
			.selectFrom("messages")
			.select(["id", "body", "note", "sent_at"])
			.where("channel_id", "=", channelId);

		const sealedQuery = await realtime.seal({ query });

		expectTypeOf(sealedQuery).toEqualTypeOf<
			SealedLiveQuery<{
				id: number;
				body: string;
				note: string | null;
				sent_at: Date;
			}>
		>();
		expect(JSON.stringify(sealedQuery)).not.toContain(channelId);
		const prepared = kyselyAdapter().prepare(query);
		expect(kyselyAdapter().querySource).toBe("kysely");
		expect(prepared.sql).toBe(
			'select "id", "body", "note", "sent_at" from "messages" where "channel_id" = $1',
		);
		expect(prepared.parameters).toEqual([{ typeOid: 0, value: channelId }]);
	});

	it("uses node-postgres-compatible encodings for ordinary Kysely values", () => {
		const db = createDatabase<Database>();
		const sentAt = new Date(2026, 8, 11, 12, 34, 56, 789);
		const query = db
			.selectFrom("messages")
			.select("id")
			.where("sent_at", ">=", sentAt)
			.where("metadata", "@>", { visible: true })
			.where("labels", "&&", sql.val(["important", "unread"]))
			.where("payload", "=", Uint8Array.of(0, 1, 127, 255));

		const prepared = kyselyAdapter().prepare(query);

		expect(prepared.parameters).toEqual([
			{
				typeOid: 0,
				value: expect.stringMatching(
					/^2026-09-11T12:34:56\.789[+-]\d{2}:\d{2}$/,
				),
			},
			{ typeOid: 0, value: '{"visible":true}' },
			{ typeOid: 0, value: '{"important","unread"}' },
			{ typeOid: 0, value: "\\x00017fff" },
		]);
	});

	it("accepts pgParam as an explicit encoding escape hatch", () => {
		const db = createDatabase<Database>();
		const query = db
			.selectFrom("messages")
			.select("id")
			.where(
				sql<boolean>`channel_id = ${pgParam.text("uuid", "123e4567-e89b-12d3-a456-426614174000")}`,
			);

		expect(kyselyAdapter().prepare(query).parameters).toEqual([
			{
				typeOid: 2950,
				value: "123e4567-e89b-12d3-a456-426614174000",
			},
		]);
	});

	it("compiles the transformed operation tree as PostgreSQL", () => {
		const db = createDatabase<CamelCaseDatabase>([new CamelCasePlugin()]);
		const query = db
			.selectFrom("messageTable")
			.select(["messageId", "bodyText"])
			.where("messageId", "=", 7);

		expect(kyselyAdapter().prepare(query)).toMatchObject({
			sql: 'select "message_id", "body_text" from "message_table" where "message_id" = $1',
			parameters: [{ typeOid: 0, value: "7" }],
		});
	});

	it("preserves explicit PostgreSQL result aliases", () => {
		const db = createDatabase<Database>();
		const query = db
			.selectFrom("messages")
			.select(["id as messageId", "body"]);

		expect(kyselyAdapter().prepare(query).sql).toBe(
			'select "id" as "messageId", "body" from "messages"',
		);
	});

	it("forwards aggregate query shapes to the Realtime proxy", () => {
		const db = createDatabase<Database>();
		const distinct = db.selectFrom("messages").select("body").distinct();
		const grouped = db
			.selectFrom("messages")
			.select(["body", sql<number>`count(*)`.as("count")])
			.groupBy("body")
			.having(sql<number>`count(*)`, ">", 1);

		expect(kyselyAdapter().prepare(distinct).sql).toContain(
			"select distinct",
		);
		expect(kyselyAdapter().prepare(grouped).sql).toMatch(
			/group by .* having /,
		);
	});

	it("leaves operation validation to the Realtime proxy", () => {
		const db = createDatabase<Database>();
		const update = db
			.updateTable("messages")
			.set({ body: "changed" })
			.where("id", "=", 1);

		expect(kyselyAdapter().prepare(update as never).sql).toBe(
			'update "messages" set "body" = $1 where "id" = $2',
		);
	});
});

function createDatabase<DB>(plugins: readonly KyselyPlugin[] = []) {
	const pool: PostgresPool = {
		async connect() {
			throw new Error("Tests must not open a database connection");
		},
		async end() {},
	};
	return new Kysely<DB>({
		dialect: new PostgresDialect({ pool }),
		plugins: [...plugins],
	});
}
