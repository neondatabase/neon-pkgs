import { describe, expect, expectTypeOf, test } from "vitest";
import type { JsonSafe } from "./operation.js";
import { toToolResult } from "./result.js";

describe("toToolResult", () => {
	test("preserves tuple positions while converting JSON values", async () => {
		const input: [Date, bigint, undefined] = [
			new Date("2026-11-09T00:00:00Z"),
			10n,
			undefined,
		];
		const { data } = await toToolResult(input);
		expectTypeOf<JsonSafe<typeof input>>().toEqualTypeOf<
			[string, string, null]
		>();
		expect(data).toEqual(["2026-11-09T00:00:00.000Z", "10", null]);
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
});
