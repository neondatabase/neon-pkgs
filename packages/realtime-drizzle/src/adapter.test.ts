import {
	createRealtime,
	rawSql,
	type SealedLiveQuery,
	type SealedSubset,
} from "@neon/realtime/server";
import { and, count, eq, gte, sql } from "drizzle-orm";
import {
	alias,
	bigint,
	boolean,
	char,
	cidr,
	customType,
	date,
	doublePrecision,
	inet,
	integer,
	interval,
	json,
	jsonb,
	line,
	macaddr,
	macaddr8,
	numeric,
	pgEnum,
	pgTable,
	point,
	real,
	serial,
	smallint,
	text,
	time,
	timestamp,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { drizzleAdapter } from "./index.js";

const channels = pgTable("adapter_channels", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
});

const messages = pgTable("adapter_messages", {
	id: serial("id").primaryKey(),
	channelId: text("channel_id").notNull(),
	authorId: text("author_id").notNull(),
	body: text("body").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
	sequence: integer("sequence").notNull(),
	note: text("note"),
	published: boolean("published").notNull(),
});

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
	dataType: () => "bytea",
	toDriver: (value) => value,
});

const priority = pgEnum("adapter_priority", ["low", "high"]);

const parameterTypes = pgTable("adapter_parameter_types", {
	id: serial("id").primaryKey(),
	boolValue: boolean("bool_value").notNull(),
	int2Value: smallint("int2_value").notNull(),
	int8Value: bigint("int8_value", { mode: "bigint" }).notNull(),
	float4Value: real("float4_value").notNull(),
	float8Value: doublePrecision("float8_value").notNull(),
	numericValue: numeric("numeric_value", {
		precision: 12,
		scale: 3,
	}).notNull(),
	varcharValue: varchar("varchar_value", { length: 64 }).notNull(),
	charValue: char("char_value", { length: 3 }).notNull(),
	uuidValue: uuid("uuid_value").notNull(),
	dateValue: date("date_value", { mode: "date" }).notNull(),
	timestampValue: timestamp("timestamp_value").notNull(),
	timestamptzValue: timestamp("timestamptz_value", {
		withTimezone: true,
	}).notNull(),
	timeValue: time("time_value").notNull(),
	timetzValue: time("timetz_value", { withTimezone: true }).notNull(),
	intervalValue: interval("interval_value").notNull(),
	jsonValue: json("json_value").notNull(),
	jsonbValue: jsonb("jsonb_value").notNull(),
	inetValue: inet("inet_value").notNull(),
	cidrValue: cidr("cidr_value").notNull(),
	macaddrValue: macaddr("macaddr_value").notNull(),
	macaddr8Value: macaddr8("macaddr8_value").notNull(),
	pointValue: point("point_value").notNull(),
	lineValue: line("line_value").notNull(),
	int4ArrayValue: integer("int4_array_value").array().notNull(),
	byteaValue: bytea("bytea_value").notNull(),
	priorityValue: priority("priority_value").notNull(),
});

const db = drizzle(async () => ({ rows: [] }));
const SECRET = "nrt_live_1BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("concrete Drizzle query adapter", () => {
	it("rejects directly selected number-mode bigint values before sealing", async () => {
		const notes = pgTable("number_notes", {
			id: bigint("id", { mode: "number" }).primaryKey(),
		});
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			adapter: drizzleAdapter(),
		});
		const aliased = alias(notes, "aliased_notes");
		const subquery = db.select().from(notes).as("selected_notes");
		for (const query of [
			db.select().from(notes),
			db.select({ id: notes.id }).from(notes),
			db.select({ id: aliased.id }).from(aliased),
			db.select().from(subquery),
		]) {
			await expect(realtime.seal({ query })).rejects.toThrow(
				/selected field "id" uses unsupported bigint.*mode: "number"/,
			);
		}
	});

	it("accepts bigint-mode values and does not reject unselected number-mode columns", () => {
		const notes = pgTable("bigint_notes", {
			id: bigint("id", { mode: "bigint" }).primaryKey(),
			sequence: bigint("sequence", { mode: "number" }),
		});
		const query = db
			.select({ id: notes.id })
			.from(notes)
			.where(eq(notes.sequence, 1));

		expect(() => drizzleAdapter().prepare(query)).not.toThrow();
	});

	it("supports an SQL integer cast for number-valued counts without a Drizzle decoder", () => {
		const query = db
			.select({
				total: sql<number>`cast(count(*) as integer)`.as("total"),
			})
			.from(messages);

		expect(drizzleAdapter().prepare(query).sql).toContain(
			'cast(count(*) as integer) as "total"',
		);
	});

	it("does not execute or generically reject expression result decoders", () => {
		const mapFromDriverValue = vi.fn(Number);
		const query = db
			.select({
				id: sql<number>`${messages.id}`
					.mapWith(mapFromDriverValue)
					.as("id"),
			})
			.from(messages);
		const aggregate = db
			.select({ total: count().as("total") })
			.from(messages);

		expect(() => drizzleAdapter().prepare(query)).not.toThrow();
		expect(() => drizzleAdapter().prepare(aggregate)).not.toThrow();
		expect(mapFromDriverValue).not.toHaveBeenCalled();
	});

	it("builds typed subset callbacks over the parent's selected output", async () => {
		const adapter = drizzleAdapter();
		const prepare = vi.fn(adapter.prepare);
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			adapter: { ...adapter, prepare },
		});
		const parent = db
			.select({
				id: messages.id,
				body: messages.body,
				created_at: messages.createdAt,
				upper_body: sql<string>`upper(${messages.body})`.as(
					"upper_body",
				),
			})
			.from(messages)
			.where(eq(messages.channelId, "private-channel"));
		const query = realtime.query(parent);
		const subset = await query.sealSubset((subsetQuery, fields) => {
			const checkTypes = () => {
				// @ts-expect-error the parent does not expose channelId
				fields.channelId;
				// @ts-expect-error native Date columns reject string operands
				eq(fields.created_at, "yesterday");
			};
			void checkTypes;
			return subsetQuery
				.where(eq(fields.upper_body, "HELLO"))
				.orderBy(fields.id)
				.limit(50);
		});
		expectTypeOf(subset).toEqualTypeOf<
			SealedSubset<{
				id: number;
				body: string;
				created_at: Date;
				upper_body: string;
			}>
		>();
		const native = prepare.mock.calls[1]?.[0]?.toSQL();
		expect(native?.sql).toContain('from "__parent"');
		expect(native?.sql).not.toContain("adapter_messages");
		expect(native?.params).toEqual(["HELLO", 50]);
		const prebuilt = db
			.select()
			.from(query.source)
			.where(eq(query.source.id, 7));
		await query.sealSubset(prebuilt);
		expect(prepare.mock.calls[2]?.[0]?.toSQL().params).toEqual([7]);
		await query.sealSubset((subsetQuery, fields) =>
			subsetQuery.where(eq(fields.id, 8)).limit(2),
		);
		expect(prepare.mock.calls[3]?.[0]?.toSQL().params).toEqual([8, 2]);
		const since = new Date("2026-01-01T00:00:00.000Z");
		await query.sealSubset((subsetQuery, fields) =>
			subsetQuery.where(gte(fields.created_at, since)),
		);
		expect(prepare.mock.calls[4]?.[0]?.toSQL().params).toEqual([
			since.toISOString(),
		]);
		const checkRawTypes = () => {
			const rawParent = realtime.query(
				rawSql<{ id: number }>("SELECT id FROM messages"),
			);
			// @ts-expect-error raw SQL has no inferred ORM relation
			rawParent.source;
			// @ts-expect-error raw SQL has no ORM callback context
			rawParent.sealSubset(() => prebuilt);
		};
		void checkRawTypes;
	});

	it("uses Drizzle's SQL and driver-ready values with OID zero", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			adapter: drizzleAdapter(),
		});
		const channelId = "general";
		const viewerId = "user-7";
		const minimumSequence = 3;
		const query = db
			.select({
				messageId: sql<number>`${messages.id}`.as("messageId"),
				channelId: sql<string>`${messages.channelId}`.as("channelId"),
				body: messages.body,
				createdAt: sql<Date>`${messages.createdAt}`.as("createdAt"),
				note: messages.note,
			})
			.from(messages)
			.where(
				and(
					eq(messages.channelId, channelId),
					eq(messages.authorId, viewerId),
					gte(messages.sequence, minimumSequence),
				),
			);

		const sealedQuery = await realtime.seal({ query });

		expectTypeOf(sealedQuery).toEqualTypeOf<
			SealedLiveQuery<{
				messageId: number;
				channelId: string;
				body: string;
				createdAt: Date;
				note: string | null;
			}>
		>();
		expect(JSON.stringify(sealedQuery)).not.toContain(channelId);
		expect(JSON.stringify(sealedQuery)).not.toContain(viewerId);

		expect(fetch).not.toHaveBeenCalled();

		const prepared = drizzleAdapter().prepare(query);
		expect(drizzleAdapter().querySource).toBe("drizzle");
		expect(prepared.sql).toContain("$1");
		expect(prepared.sql).toContain("$2");
		expect(prepared.sql).toContain("$3");
		expect(prepared.sql).not.toContain(channelId);
		expect(prepared.sql).not.toContain(viewerId);
		expect(prepared.parameters.map(decodeParameter)).toEqual([
			channelId,
			viewerId,
			String(minimumSequence),
		]);
		expect(prepared.parameters.map(({ typeOid }) => typeOid)).toEqual([
			0, 0, 0,
		]);
	});

	it("fingerprints the separately bound values", async () => {
		const realtime = createRealtime({
			secret: SECRET,
			db: "app",
			adapter: drizzleAdapter(),
		});
		const query = (channelId: string) =>
			db
				.select({ id: messages.id })
				.from(messages)
				.where(eq(messages.channelId, channelId));

		const first = await realtime.seal({ query: query("general") });
		const repeated = await realtime.seal({ query: query("general") });
		const changed = await realtime.seal({ query: query("random") });

		expect(first.queryFingerprint).toBe(repeated.queryFingerprint);
		expect(first.queryFingerprint).not.toBe(changed.queryFingerprint);
	});

	it("supports Drizzle's built-in PostgreSQL parameter encoders", () => {
		const instant = new Date("2026-09-11T12:34:56.789Z");
		const bytes = Uint8Array.of(0, 1, 127, 255);
		const query = db
			.select({ id: parameterTypes.id })
			.from(parameterTypes)
			.where(
				and(
					eq(parameterTypes.boolValue, true),
					eq(parameterTypes.int2Value, 12),
					eq(parameterTypes.int8Value, 9_007_199_254_740_993n),
					eq(parameterTypes.float4Value, 1.25),
					eq(parameterTypes.float8Value, 2.5),
					eq(parameterTypes.numericValue, "123456.789"),
					eq(parameterTypes.varcharValue, "varchar"),
					eq(parameterTypes.charValue, "abc"),
					eq(
						parameterTypes.uuidValue,
						"123e4567-e89b-12d3-a456-426614174000",
					),
					eq(parameterTypes.dateValue, instant),
					eq(parameterTypes.timestampValue, instant),
					eq(parameterTypes.timestamptzValue, instant),
					eq(parameterTypes.timeValue, "12:34:56"),
					eq(parameterTypes.timetzValue, "12:34:56+02"),
					eq(parameterTypes.intervalValue, "1 day 02:03:04"),
					eq(parameterTypes.jsonValue, { enabled: true }),
					eq(parameterTypes.jsonbValue, { nested: [1, 2] }),
					eq(parameterTypes.inetValue, "192.0.2.1"),
					eq(parameterTypes.cidrValue, "192.0.2.0/24"),
					eq(parameterTypes.macaddrValue, "08:00:2b:01:02:03"),
					eq(parameterTypes.macaddr8Value, "08:00:2b:ff:fe:01:02:03"),
					eq(parameterTypes.pointValue, [1.5, 2.5]),
					eq(parameterTypes.lineValue, [1, 2, 3]),
					eq(parameterTypes.int4ArrayValue, [1, 2, 3]),
					eq(parameterTypes.byteaValue, bytes),
				),
			);

		const prepared = drizzleAdapter().prepare(query);

		expect(prepared.parameters.every(({ typeOid }) => typeOid === 0)).toBe(
			true,
		);
		const decoded = prepared.parameters.map(decodeParameter);
		expect(decoded[0]).toBe("true");
		expect(decoded[9]).toContain("2026-09-11");
		expect(decoded[15]).toBe('{"enabled":true}');
		expect(decoded[23]).toBe("{1,2,3}");
		expect(decoded[24]).toBe("\\x00017fff");
	});

	it("also uses OID zero for database-specific parameter types", () => {
		const query = db
			.select({ id: parameterTypes.id })
			.from(parameterTypes)
			.where(eq(parameterTypes.priorityValue, "high"));

		const prepared = drizzleAdapter().prepare(query);
		expect(prepared.parameters.map(decodeParameter)).toEqual(["high"]);
		expect(prepared.parameters.map(({ typeOid }) => typeOid)).toEqual([0]);
	});

	it("does not need result metadata for outer joins", () => {
		const query = db
			.select({
				id: messages.id,
				name: channels.name,
			})
			.from(messages)
			.leftJoin(channels, eq(messages.channelId, channels.id));

		expect(drizzleAdapter().prepare(query)).toMatchObject({
			parameters: [],
		});
	});

	it("uses OID zero when Drizzle has no parameter type metadata", () => {
		const query = db
			.select({ id: messages.id })
			.from(messages)
			.where(sql`${messages.channelId} = ${"general"}`);

		const prepared = drizzleAdapter().prepare(query);
		expect(prepared.parameters.map(decodeParameter)).toEqual(["general"]);
		expect(prepared.parameters.map(({ typeOid }) => typeOid)).toEqual([0]);
	});

	it("accepts parameters safely inlined by Drizzle", () => {
		const condition = eq(messages.channelId, "general").inlineParams();
		const query = db
			.select({ id: messages.id })
			.from(messages)
			.where(condition);

		expect(drizzleAdapter().prepare(query)).toMatchObject({
			parameters: [],
		});
	});

	it("defers result types to the subscription schema", () => {
		const query = db
			.select({ published: messages.published })
			.from(messages);

		expect(() => drizzleAdapter().prepare(query)).not.toThrow();
	});

	it("accepts explicitly aliased computed selections", () => {
		const query = db
			.select({
				upperBody: sql<string>`upper(${messages.body})`.as("upperBody"),
			})
			.from(messages);

		expect(() => drizzleAdapter().prepare(query)).not.toThrow();
	});

	it("forwards aggregate query shapes to the Realtime proxy", () => {
		const distinct = db
			.selectDistinct({ body: messages.body })
			.from(messages);
		const grouped = db
			.select({
				body: messages.body,
				count: sql<number>`cast(count(*) as integer)`.as("count"),
			})
			.from(messages)
			.groupBy(messages.body)
			.having(sql`count(*) > 1`);

		expect(drizzleAdapter().prepare(distinct).sql).toContain(
			"select distinct",
		);
		expect(drizzleAdapter().prepare(grouped).sql).toMatch(
			/group by .* having /,
		);
	});
});

function decodeParameter(parameter: { readonly value: string | null }) {
	return parameter.value;
}
