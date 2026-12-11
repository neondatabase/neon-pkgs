import { expect, test } from "vitest";

import { parseClaudeVersion, versionAtLeast } from "./binary.js";

test("parseClaudeVersion reads the semver out of `claude --version`", () => {
	expect(parseClaudeVersion("2.1.325 (Claude Code)\n")).toBe("2.1.325");
	expect(parseClaudeVersion("Claude Code v2.10.0-beta.1")).toBe("2.10.0");
	expect(parseClaudeVersion("nightly")).toBeUndefined();
});

test("versionAtLeast compares numerically", () => {
	expect(versionAtLeast("2.1.290", "2.1.290")).toBe(true);
	expect(versionAtLeast("2.1.289", "2.1.290")).toBe(false);
	expect(versionAtLeast("2.10.0", "2.1.290")).toBe(true);
	expect(versionAtLeast("3.0.0", "2.1.290")).toBe(true);
	expect(versionAtLeast("1.99.999", "2.1.290")).toBe(false);
});
