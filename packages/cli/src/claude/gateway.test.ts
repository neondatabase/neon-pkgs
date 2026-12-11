import { describe, expect, test } from "vitest";

import { credentialName, parseTokenTtl } from "./gateway.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("parseTokenTtl", () => {
	test.each([
		["30m", 30 * MINUTE],
		["12h", 12 * 60 * MINUTE],
		["7d", 7 * DAY],
		[" 2H ", 2 * 60 * MINUTE],
	])("%s", (text, ms) => {
		expect(parseTokenTtl(text)).toEqual({ ms });
	});

	test("clamps to the API's range, with a margin at the 1 minute floor", () => {
		expect(parseTokenTtl("0m")).toEqual({ ms: 2 * MINUTE, clamped: "2m" });
		expect(parseTokenTtl("1m")).toEqual({ ms: 2 * MINUTE, clamped: "2m" });
		expect(parseTokenTtl("2m")).toEqual({ ms: 2 * MINUTE });
		expect(parseTokenTtl("400d")).toEqual({
			ms: 365 * DAY,
			clamped: "365d",
		});
		expect(parseTokenTtl("365d")).toEqual({ ms: 365 * DAY });
	});

	test.each([
		"",
		"12",
		"h",
		"1.5h",
		"12s",
		"-1h",
		"soon",
	])("rejects %j", (text) => {
		expect(() => parseTokenTtl(text)).toThrow(
			"--token-ttl must be a number followed by m, h, or d",
		);
	});
});

test("credentialName stamps the branch and the UTC time", () => {
	expect(
		credentialName("main", new Date(Date.UTC(2026, 11, 1, 9, 5, 7))),
	).toBe("neon-claude main 20261201090507");
});
