import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
	addSessionStartHook,
	buildGatewaySettings,
	hasCustomStatusLine,
	mergeSettings,
	resolveLaunchModel,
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
				// C1 (R31): custom headers and every provider switch Claude Code honours.
				ANTHROPIC_CUSTOM_HEADERS: "",
				CLAUDE_CODE_USE_BEDROCK: "",
				CLAUDE_CODE_USE_VERTEX: "",
				CLAUDE_CODE_USE_FOUNDRY: "",
				CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
				CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
				CLAUDE_CODE_USE_MANTLE: "",
				CLAUDE_CODE_USE_GATEWAY: "",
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

describe("resolveLaunchModel (M1)", () => {
	test("--model, else the passthrough settings' model, else the default", () => {
		expect(resolveLaunchModel("claude-haiku-5-5", { model: "x" })).toBe(
			"claude-haiku-5-5",
		);
		expect(
			resolveLaunchModel(undefined, { model: "claude-opus-5-5" }),
		).toBe("claude-opus-5-5");
		expect(resolveLaunchModel(undefined, {})).toBe("claude-sonnet-5-5");
		expect(resolveLaunchModel(undefined, { model: " " })).toBe(
			"claude-sonnet-5-5",
		);
		expect(resolveLaunchModel(undefined, { model: 3 })).toBe(
			"claude-sonnet-5-5",
		);
	});
});

describe("addSessionStartHook", () => {
	const hook = {
		matcher: "startup",
		hooks: [{ type: "command", command: "g" }],
	};

	test("appends to the user's own SessionStart hooks and keeps the rest", () => {
		const mine = { hooks: [{ type: "command", command: "mine" }] };
		expect(
			addSessionStartHook(
				{ model: "m", hooks: { SessionStart: [mine], Stop: [mine] } },
				hook,
			),
		).toEqual({
			model: "m",
			hooks: { SessionStart: [mine, hook], Stop: [mine] },
		});
	});

	test("with no hooks, or hooks that aren't an object", () => {
		expect(addSessionStartHook({}, hook)).toEqual({
			hooks: { SessionStart: [hook] },
		});
		expect(addSessionStartHook({ hooks: "x" }, hook)).toEqual({
			hooks: { SessionStart: [hook] },
		});
	});
});

describe("hasCustomStatusLine (q7)", () => {
	const empty = () => mkdtempSync(join(tmpdir(), "neon-claude-sl-"));
	const withProject = (file: string) => {
		const cwd = empty();
		mkdirSync(join(cwd, ".claude"));
		writeFileSync(
			join(cwd, ".claude", file),
			JSON.stringify({ statusLine: { type: "command", command: "x" } }),
		);
		return cwd;
	};
	const env = () => ({ CLAUDE_CONFIG_DIR: empty() });

	test("none anywhere", async () => {
		expect(
			await hasCustomStatusLine({}, { env: env(), cwd: empty() }),
		).toBe(false);
	});

	test.for([
		["settings.json"],
		["settings.local.json"],
	])("the project's .claude/%s", async ([file]) => {
		expect(
			await hasCustomStatusLine(
				{},
				{ env: env(), cwd: withProject(file) },
			),
		).toBe(true);
	});

	test("the passthrough settings or the user's Claude settings", async () => {
		expect(
			await hasCustomStatusLine(
				{ statusLine: {} },
				{ env: env(), cwd: empty() },
			),
		).toBe(true);
		const config = empty();
		writeFileSync(
			join(config, "settings.json"),
			JSON.stringify({ statusLine: { type: "command", command: "x" } }),
		);
		expect(
			await hasCustomStatusLine(
				{},
				{ env: { CLAUDE_CONFIG_DIR: config }, cwd: empty() },
			),
		).toBe(true);
	});
});
