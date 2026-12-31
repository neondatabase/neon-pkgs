import { describe, expect, expectTypeOf, test } from "vitest";
import { toToolResult } from "./result.js";

const blob = () => new Blob(["hi"], { type: "text/plain" });
const encoded = { base64: "aGk=", contentType: "text/plain", size: 2 };

describe("toToolResult", () => {
	test("preserves Loki sample positions through JSON-safe result types", async () => {
		const samples: readonly (readonly [number, string])[] = [
			[1793491200.5, "9007199254740993"],
		];
		const { data } = await toToolResult(samples);
		expectTypeOf(data).toEqualTypeOf<[number, string][]>();
		expect(data).toEqual(samples);
	});

	test("serializes a Buffer the way JSON.stringify does", async () => {
		const payload = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
		const { data } = await toToolResult([{ payload }]);
		expect(data).toEqual([
			{ payload: { type: "Buffer", data: [222, 173, 190, 239] } },
		]);
		expect(data).toEqual(JSON.parse(JSON.stringify([{ payload }])));
	});

	test("keeps dates as ISO strings and bigints as strings", async () => {
		const { data } = await toToolResult({
			at: new Date("2026-11-09T00:00:00.000Z"),
			size: 10n,
		});
		expect(data).toEqual({ at: "2026-11-09T00:00:00.000Z", size: "10" });
	});

	test("encodes a Blob wherever it appears", async () => {
		expect((await toToolResult(blob())).data).toEqual(encoded);
		const { data } = await toToolResult({
			files: [blob(), { inner: blob() }],
			wrapped: { toJSON: blob },
			missing: undefined,
		});
		expect(data).toEqual({
			files: [encoded, { inner: encoded }],
			wrapped: encoded,
			missing: null,
		});
	});

	test("keeps a __proto__ key as an own property", async () => {
		const row = JSON.parse('{"__proto__": {"polluted": true}, "id": 1}');
		const { data } = await toToolResult([row]);
		expect(Object.keys(data[0] ?? {})).toEqual(["__proto__", "id"]);
		expect(JSON.stringify(data)).toBe(
			'[{"__proto__":{"polluted":true},"id":1}]',
		);
		expect(Object.getPrototypeOf(data[0])).toBe(Object.prototype);
	});

	test("refuses a value JSON cannot hold", async () => {
		await expect(toToolResult({ run: () => 1 })).rejects.toThrow(
			"Unsupported tool result value: function",
		);
	});
});
