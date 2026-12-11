import { pgTypeOids } from "@neon/realtime/client";
import { describe, expect, it } from "vitest";

import { tanstackParsers } from "./index.js";

describe("TanStack PostgreSQL parser preset", () => {
	it("preserves integers outside JavaScript's safe number range", () => {
		const parse = tanstackParsers[pgTypeOids.int8];
		if (!parse) throw new Error("missing int8 parser");
		expect(parse("9223372036854775807")).toBe(9223372036854775807n);
		expect(parse("-9223372036854775808")).toBe(-9223372036854775808n);
	});

	it("preserves the exact date and timestamp text, including microseconds", () => {
		for (const [oid, value] of [
			[pgTypeOids.date, "2026-12-02"],
			[pgTypeOids.timestamp, "2026-12-02 10:00:00.123456"],
			[pgTypeOids.timestamptz, "2026-12-02 10:00:00.123457+00"],
		] as const) {
			const parse = tanstackParsers[oid];
			if (!parse) throw new Error("missing temporal parser");
			expect(parse(value)).toBe(value);
		}
	});
});
