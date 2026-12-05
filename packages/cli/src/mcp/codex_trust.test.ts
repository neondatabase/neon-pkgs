import { describe, expect, test } from "vitest";

import { codexTrusts } from "./codex_trust.js";

describe("codexTrusts", () => {
	const projects = {
		"c:\\users\\dev\\app": { trust_level: "trusted" },
	};

	test("matches Windows trust keys case-insensitively", () => {
		expect(codexTrusts(projects, ["C:\\Users\\dev\\app"], "win32")).toBe(
			true,
		);
	});

	test("matches keys case-sensitively on other platforms", () => {
		expect(codexTrusts(projects, ["C:\\Users\\dev\\app"], "linux")).toBe(
			false,
		);
	});
});
