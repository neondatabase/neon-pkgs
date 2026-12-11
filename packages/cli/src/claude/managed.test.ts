import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
	checkManagedSettings,
	findManagedOverrides,
	managedSettingsDir,
	overridingKeys,
} from "./managed.js";

const SECRET = "sk-ant-managed-secret-value";

const managedDir = (
	file?: unknown,
	dropIns: Record<string, unknown> = {},
): string => {
	const dir = mkdtempSync(join(tmpdir(), "neon-claude-managed-"));
	if (file !== undefined) {
		writeFileSync(
			join(dir, "managed-settings.json"),
			typeof file === "string" ? file : JSON.stringify(file),
		);
	}
	if (Object.keys(dropIns).length > 0) {
		mkdirSync(join(dir, "managed-settings.d"));
		for (const [name, content] of Object.entries(dropIns)) {
			writeFileSync(
				join(dir, "managed-settings.d", name),
				typeof content === "string" ? content : JSON.stringify(content),
			);
		}
	}
	return dir;
};

describe("managedSettingsDir", () => {
	test("Claude Code's per-platform dir, or the test override", () => {
		expect(managedSettingsDir("linux", {})).toBe("/etc/claude-code");
		expect(managedSettingsDir("darwin", {})).toBe(
			"/Library/Application Support/ClaudeCode",
		);
		expect(
			managedSettingsDir("linux", {
				NEON_CLAUDE_MANAGED_SETTINGS_DIR: "/x",
			}),
		).toBe("/x");
	});
});

describe("overridingKeys", () => {
	test("names the credential, base URL, model and provider keys, never values", () => {
		const keys = overridingKeys({
			apiKeyHelper: `echo ${SECRET}`,
			permissions: { allow: [] },
			env: {
				ANTHROPIC_BASE_URL: "https://elsewhere.example",
				ANTHROPIC_API_KEY: SECRET,
				ANTHROPIC_AUTH_TOKEN: SECRET,
				ANTHROPIC_CUSTOM_HEADERS: `x-key: ${SECRET}`,
				ANTHROPIC_MODEL: "m",
				ANTHROPIC_DEFAULT_OPUS_MODEL: "m",
				ANTHROPIC_SMALL_FAST_MODEL: "m",
				CLAUDE_CODE_USE_BEDROCK: "1",
				CLAUDE_CODE_USE_GATEWAY: "1",
				ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "fine",
				OTEL_EXPORTER_OTLP_HEADERS: SECRET,
				DISABLE_AUTOUPDATER: "1",
			},
		});
		expect(keys).toEqual([
			"apiKeyHelper",
			"env.ANTHROPIC_BASE_URL",
			"env.ANTHROPIC_API_KEY",
			"env.ANTHROPIC_AUTH_TOKEN",
			"env.ANTHROPIC_CUSTOM_HEADERS",
			"env.ANTHROPIC_MODEL",
			"env.ANTHROPIC_DEFAULT_OPUS_MODEL",
			"env.ANTHROPIC_SMALL_FAST_MODEL",
			"env.CLAUDE_CODE_USE_BEDROCK",
			"env.CLAUDE_CODE_USE_GATEWAY",
		]);
		expect(JSON.stringify(keys)).not.toContain(SECRET);
	});

	test("empty values and other settings are not overrides", () => {
		expect(
			overridingKeys({
				apiKeyHelper: "",
				env: { ANTHROPIC_BASE_URL: "", CLAUDE_CODE_USE_VERTEX: null },
				hooks: {},
			}),
		).toEqual([]);
		expect(overridingKeys([])).toEqual([]);
		expect(overridingKeys("x")).toEqual([]);
	});
});

describe("findManagedOverrides", () => {
	test("reads the managed file and its *.json drop-ins in name order", async () => {
		const dir = managedDir(
			{ apiKeyHelper: "x" },
			{
				"20-base.json": { env: { ANTHROPIC_BASE_URL: "u" } },
				"10-ok.json": { permissions: {} },
				".hidden.json": { apiKeyHelper: "x" },
				"notes.txt": "apiKeyHelper",
				"05-headers.json": { env: { ANTHROPIC_CUSTOM_HEADERS: "h" } },
			},
		);
		symlinkSync(
			join(dir, "managed-settings.d", "20-base.json"),
			join(dir, "managed-settings.d", "30-link.json"),
		);
		expect(await findManagedOverrides(dir)).toEqual({
			overrides: [
				{
					file: join(dir, "managed-settings.json"),
					keys: ["apiKeyHelper"],
				},
				{
					file: join(dir, "managed-settings.d", "05-headers.json"),
					keys: ["env.ANTHROPIC_CUSTOM_HEADERS"],
				},
				{
					file: join(dir, "managed-settings.d", "20-base.json"),
					keys: ["env.ANTHROPIC_BASE_URL"],
				},
				{
					file: join(dir, "managed-settings.d", "30-link.json"),
					keys: ["env.ANTHROPIC_BASE_URL"],
				},
			],
			unreadable: [],
		});
	});

	test("no managed settings at all", async () => {
		expect(await findManagedOverrides(managedDir())).toEqual({
			overrides: [],
			unreadable: [],
		});
	});

	test("a file that isn't JSON is reported as unreadable", async () => {
		const dir = managedDir("{nope");
		expect(await findManagedOverrides(dir)).toEqual({
			overrides: [],
			unreadable: [
				{
					file: join(dir, "managed-settings.json"),
					reason: "not valid JSON",
				},
			],
		});
	});
});

describe("checkManagedSettings", () => {
	test("refuses, naming the file and the keys but no value", async () => {
		const dir = managedDir({
			apiKeyHelper: `echo ${SECRET}`,
			env: { ANTHROPIC_CUSTOM_HEADERS: SECRET },
		});
		const check = checkManagedSettings({ allow: false, dir });
		await expect(check).rejects.toThrow(
			`${join(dir, "managed-settings.json")} sets apiKeyHelper, env.ANTHROPIC_CUSTOM_HEADERS`,
		);
		await expect(check).rejects.toThrow("--allow-managed-settings");
		await expect(check).rejects.not.toThrow(SECRET);
	});

	test("--allow-managed-settings only warns", async () => {
		const dir = managedDir({ apiKeyHelper: "x" });
		await expect(
			checkManagedSettings({ allow: true, dir }),
		).resolves.toBeUndefined();
	});

	test("unrelated managed settings launch", async () => {
		const dir = managedDir({ permissions: { deny: ["Bash(rm:*)"] } });
		await expect(
			checkManagedSettings({ allow: false, dir }),
		).resolves.toBeUndefined();
	});
});
