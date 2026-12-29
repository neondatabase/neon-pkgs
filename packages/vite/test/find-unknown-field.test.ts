import { Schema } from "effect";
import { expect, test } from "vitest";
import { findUnknownField } from "../src/client/find-unknown-field.js";
import { shapesOf } from "../src/lib/shapes-of.js";

const Row = Schema.Struct({ a: Schema.String });
class Item extends Schema.Class<Item>("Item")({
	a: Schema.String,
	due: Schema.optionalKey(Schema.Date),
}) {}

test.each<
	[
		string,
		Schema.Codec<unknown, unknown>,
		unknown,
		(string | number)[] | undefined,
	]
>([
	["a class", Item, { a: "a", b: 1 }, ["b"]],
	[
		"renamed keys",
		Row.pipe(Schema.encodeKeys({ a: "b" })),
		{ b: "a", a: "a" },
		["a"],
	],
	[
		"checks",
		Row.check(Schema.isMinProperties(1), Schema.isMaxProperties(9)),
		{ a: "a", b: 1 },
		["b"],
	],
	["a value or null", Schema.NullOr(Row), { a: "a", b: 1 }, ["b"]],
	[
		"the rest of a tuple",
		Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Row]),
		["a", { a: "a" }, { a: "a", b: 1 }],
		[2, "b"],
	],
	[
		"the values of a map",
		Schema.ReadonlyMap(Schema.String, Row),
		[["k", { a: "a", b: 1 }]],
		[0, 1, "b"],
	],

	[
		"fields with a pattern",
		Schema.StructWithRest(Row, [
			Schema.Record(
				Schema.String.check(Schema.isPattern(/^x/)),
				Schema.String,
			),
		]),
		{ a: "a", xx: "b" },
		undefined,
	],
	[
		"a record",
		Schema.Record(Schema.String, Schema.Unknown),
		{ any: { any: 1 } },
		undefined,
	],
	[
		"a record with a pattern",
		Schema.StructWithRest(Row, [
			Schema.Record(
				Schema.TemplateLiteral(["x-", Schema.String]),
				Schema.String,
			),
		]),
		{ a: "a", "x-b": "b" },
		undefined,
	],
	[
		"a struct or a record",
		Schema.Union([Schema.Record(Schema.String, Schema.Unknown), Row]),
		{ a: "a", any: 1 },
		undefined,
	],
	[
		"a list of rows or of anything",
		Schema.Union([Schema.Array(Schema.Unknown), Schema.Array(Row)]),
		[{ any: 1 }],
		undefined,
	],
	["an empty struct", Schema.Struct({}), { any: 1 }, undefined],
	["JSON", Schema.Json, { any: [{ any: 1 }] }, undefined],
])("a payload with %s", (_, schema, payload, path) => {
	const codec = Schema.toCodecJson(schema);
	expect(
		findUnknownField(payload, shapesOf(Schema.toEncoded(codec).ast)),
	).toEqual(path);

	// The API takes the payload, and says the same when it is told to be strict.
	expect(Schema.is(Schema.toEncoded(codec))(payload)).toBe(true);
	if (path) {
		const strict = Schema.decodeUnknownResult(codec, {
			onExcessProperty: "error",
		})(payload);
		expect(strict._tag).toBe("Failure");
	}
});
