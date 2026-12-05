import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "@neon/config-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeCommandSuccessExtras } from "../analytics";
import { renderNeonConfig } from "../config_template";
import { openRegistry, type Registry } from "../functions/source";
import { FIXTURE_REGISTRY_DIR } from "../test_utils/registry";
import {
	type ScaffoldFromTemplateOptions,
	scaffoldFromTemplate,
} from "./functions_new";

// The project lives under node_modules so the generated neon.ts resolves @neon/config.
const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("functions new with a template neon.ts", () => {
	let project: string;
	let registry: Registry;

	beforeEach(async () => {
		takeCommandSuccessExtras();
		project = mkdtempSync(
			join(PACKAGE_ROOT, "node_modules", ".neon-template-config-"),
		);
		registry = await openRegistry({
			kind: "dir",
			dir: FIXTURE_REGISTRY_DIR,
		});
	});

	afterEach(() => {
		rmSync(project, { recursive: true, force: true });
	});

	const writeConfig = (source: string) =>
		writeFileSync(join(project, "neon.ts"), source);
	const readConfig = () => readFileSync(join(project, "neon.ts"), "utf8");
	const loadConfig = async () =>
		(await loadConfigFromFile({ path: join(project, "neon.ts") })).config;
	const run = async (
		options: Omit<ScaffoldFromTemplateOptions, "interactive">,
	) => {
		const result = await scaffoldFromTemplate({
			cwd: project,
			registry,
			interactive: false,
			install: false,
			...options,
		});
		if (result.cancelled) throw new Error("scaffold was cancelled");
		return result;
	};

	it("declares what each selected function needs, once", async () => {
		writeConfig(renderNeonConfig([]));

		const result = await run({
			template: "uploads",
			operations: ["describe", "cleanup"],
		});

		expect(result.config?.changes).toEqual([
			"added functions.describe",
			"added functions.cleanup",
			"added aiGateway: true",
			"added buckets.uploads",
			"added triggers.describe-uploads",
			"added triggers.cleanup-uploads",
		]);
		const config = await loadConfig();
		expect(config.aiGateway).toBe(true);
		expect(config.buckets).toEqual({ uploads: { access: "private" } });
		expect(config.triggers).toEqual({
			"describe-uploads": {
				type: "storage_object_created",
				function: "describe",
				bucket: "uploads",
				prefix: "images/",
				functionPath: "/object",
			},
			"cleanup-uploads": {
				type: "schedule",
				function: "cleanup",
				cron: "0 * * * *",
			},
		});
	});

	it("reads only the selected functions' neon.ts", async () => {
		writeConfig(renderNeonConfig([]));

		const result = await run({
			template: "uploads",
			operations: ["health"],
		});

		expect(result.config?.changes).toEqual(["added functions.health"]);
		const config = await loadConfig();
		expect(config.aiGateway).toBeUndefined();
		expect(config.buckets).toBeUndefined();
		expect(config.triggers).toBeUndefined();
	});

	it("turns a disabled service on and keeps buckets and triggers neon.ts already declares", async () => {
		writeConfig(`import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  aiGateway: false,
  functions: {
    cleanup: { name: "Mine", source: "./mine.ts" },
  },
  buckets: {
    uploads: { access: "public_read" },
  },
  triggers: {
    "cleanup-uploads": { type: "schedule", function: "cleanup", cron: "*/5 * * * *" },
  },
});
`);

		const result = await run({
			template: "uploads",
			operations: ["describe"],
		});

		expect(result.config?.changes).toEqual([
			"added functions.describe",
			"set aiGateway: false → true",
			"added triggers.describe-uploads",
		]);
		expect(result.nextSteps).toContain(
			"neon.ts already declares buckets.uploads, so it keeps yours. Check them against the template's neon.ts.",
		);
		const config = await loadConfig();
		expect(config.aiGateway).toBe(true);
		expect(config.buckets).toEqual({ uploads: { access: "public_read" } });
		expect(config.triggers?.["cleanup-uploads"]).toEqual({
			type: "schedule",
			function: "cleanup",
			cron: "*/5 * * * *",
		});
	});

	it("binds a router operation's trigger to the function and the operation's route", async () => {
		writeConfig(renderNeonConfig([]));

		await run({ template: "digest", slug: "news" });

		const config = await loadConfig();
		expect(config.auth).toBe(true);
		expect(config.triggers).toEqual({
			"daily-digest": {
				type: "schedule",
				function: "news",
				cron: "0 8 * * *",
				functionPath: "/send",
			},
		});
	});

	it("binds a template without operations to the slug it is scaffolded as", async () => {
		writeConfig(renderNeonConfig([]));

		await run({ template: "ticker", slug: "clock" });

		const config = await loadConfig();
		expect(config.aiGateway).toBe(true);
		expect(config.preview?.realtime).toBe(true);
		expect(config.triggers).toEqual({
			tick: {
				type: "schedule",
				function: "clock",
				cron: "* * * * *",
				functionPath: "/tick",
			},
		});
	});

	it("creates neon.ts with the template's needs", async () => {
		await run({ template: "ticker" });

		const config = await loadConfig();
		expect(Object.keys(config.functions ?? {})).toEqual(["ticker"]);
		expect(config.triggers?.tick?.function).toBe("ticker");
	});

	it("lists the needs instead of editing neon.ts with --no-add-to-config", async () => {
		writeConfig(renderNeonConfig([]));
		const before = readConfig();

		const result = await run({
			template: "uploads",
			operations: ["describe"],
			addToConfig: false,
		});

		expect(readConfig()).toBe(before);
		expect(result.nextSteps).toContain(
			"Declare what the template needs in neon.ts: aiGateway: true, buckets.uploads, triggers.describe-uploads.",
		);
	});
});
