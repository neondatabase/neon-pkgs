import { describe, expect, test } from "vitest";

import { codexTrustDecision } from "./codex_trust.js";

describe("codexTrustDecision", () => {
	const projects = {
		"c:\\users\\dev\\app": { trust_level: "trusted" },
	};

	test("matches Windows trust keys case-insensitively", () => {
		expect(
			codexTrustDecision(projects, ["C:\\Users\\dev\\app"], "win32"),
		).toEqual({ trusted: true });
	});

	test("matches keys case-sensitively on other platforms", () => {
		expect(
			codexTrustDecision(projects, ["C:\\Users\\dev\\app"], "linux"),
		).toEqual({ trusted: false });
	});

	test("uses the first candidate with a trust_level", () => {
		const mixed = {
			"/repo/app": { trust_level: "untrusted" },
			"/repo": { trust_level: "trusted" },
		};
		expect(
			codexTrustDecision(mixed, ["/repo/app", "/repo"], "linux"),
		).toEqual({ trusted: false, untrustedPath: "/repo/app" });

		const withoutLevel = {
			"/repo/app": {},
			"/repo": { trust_level: "trusted" },
		};
		expect(
			codexTrustDecision(withoutLevel, ["/repo/app", "/repo"], "linux"),
		).toEqual({ trusted: true });
	});
});
