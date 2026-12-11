import { describe, expect, test } from "vitest";

import {
	buildGatewaySettings,
	mergeSettings,
	splitSettingsArg,
} from "./settings.js";

describe("buildGatewaySettings", () => {
	test("points Claude Code at the gateway's anthropic dialect", () => {
		const settings = buildGatewaySettings({
			baseUrl: "https://gw.example",
			model: "claude-opus-5-5",
		});
		expect(settings).toEqual({
			apiKeyHelper: "printenv NEON_CLAUDE_GATEWAY_TOKEN",
			env: {
				ANTHROPIC_BASE_URL: "https://gw.example/anthropic",
				ANTHROPIC_API_KEY: "",
				ANTHROPIC_AUTH_TOKEN: "",
				CLAUDE_CODE_USE_BEDROCK: "",
				CLAUDE_CODE_USE_VERTEX: "",
				ANTHROPIC_MODEL: "claude-opus-5-5",
				ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
				ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
				ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
				CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
			},
		});
	});
});

describe("splitSettingsArg", () => {
	test("no --settings", () => {
		expect(splitSettingsArg(["-p", "hi"])).toEqual({ rest: ["-p", "hi"] });
	});

	test("--settings <value> and --settings=<value>", () => {
		expect(splitSettingsArg(["-p", "hi", "--settings", "a.json"])).toEqual({
			settings: "a.json",
			rest: ["-p", "hi"],
		});
		expect(splitSettingsArg(["--settings={}", "-c"])).toEqual({
			settings: "{}",
			rest: ["-c"],
		});
	});

	test("the last of several wins and all are removed", () => {
		expect(
			splitSettingsArg(["--settings", "a", "-c", "--settings=b"]),
		).toEqual({ settings: "b", rest: ["-c"] });
	});

	test("a trailing --settings with no value is an error", () => {
		expect(() => splitSettingsArg(["--settings"])).toThrow(
			"--settings needs a value: a settings file path or a JSON object",
		);
	});
});

describe("mergeSettings", () => {
	test("deep-merges objects with ours winning, and replaces arrays", () => {
		expect(
			mergeSettings(
				{
					env: { A: "1", ANTHROPIC_MODEL: "x" },
					permissions: { allow: ["a"], deny: ["b"] },
					model: "opus",
				},
				{
					env: { ANTHROPIC_MODEL: "y" },
					permissions: { allow: ["c"] },
				},
			),
		).toEqual({
			env: { A: "1", ANTHROPIC_MODEL: "y" },
			permissions: { allow: ["c"], deny: ["b"] },
			model: "opus",
		});
	});

	test("ours replaces a non-object value of theirs", () => {
		expect(mergeSettings({ env: "nope" }, { env: { A: "1" } })).toEqual({
			env: { A: "1" },
		});
	});
});
