import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	installedConfigVersion,
	planScaffold,
	type ScaffoldNeeds,
	supportsDeclaredEnv,
	templateConfigEdits,
} from "./scaffold.js";
import type { TemplateConfig } from "./template_config.js";

const config = (overrides: Partial<TemplateConfig>): TemplateConfig => ({
	auth: false,
	dataApi: false,
	aiGateway: false,
	realtime: false,
	buckets: [],
	triggers: [],
	...overrides,
});

const need = (
	module: string,
	overrides: Partial<TemplateConfig>,
	at: { slug: string; route?: string } = { slug: "fn" },
): ScaffoldNeeds => ({ module, ...at, config: config(overrides) });

describe("templateConfigEdits", () => {
	it("turns on a service any selected function needs, once", () => {
		expect(
			templateConfigEdits([
				need("functions/a.ts", { aiGateway: true }),
				need("functions/b.ts", { aiGateway: false, auth: true }),
			]),
		).toEqual([
			{ kind: "service", service: "auth" },
			{ kind: "service", service: "ai-gateway" },
		]);
	});

	it("treats a bucket without access as private", () => {
		expect(
			templateConfigEdits([
				need("functions/a.ts", { buckets: [{ name: "uploads" }] }),
				need("functions/b.ts", {
					buckets: [{ name: "uploads", access: "private" }],
				}),
			]),
		).toEqual([{ kind: "bucket", name: "uploads", access: "private" }]);
	});

	it("refuses a bucket two functions declare with different access", () => {
		expect(() =>
			templateConfigEdits([
				need("functions/a.ts", { buckets: [{ name: "uploads" }] }),
				need("functions/b.ts", {
					buckets: [{ name: "uploads", access: "public_read" }],
				}),
			]),
		).toThrow(
			"functions/b.neon.ts: bucket uploads has a different access than in functions/a.neon.ts.",
		);
	});

	it("refuses a trigger name two functions declare", () => {
		const trigger = {
			name: "nightly",
			type: "schedule" as const,
			function: "a",
			cron: "0 3 * * *",
		};
		expect(() =>
			templateConfigEdits([
				need("functions/a.ts", { triggers: [trigger] }),
				need("functions/b.ts", {
					triggers: [{ ...trigger, function: "b" }],
				}),
			]),
		).toThrow(
			"functions/b.neon.ts: trigger nightly is also declared in functions/a.neon.ts.",
		);
	});

	it("posts a router operation's trigger to its route and refuses its own functionPath", () => {
		const trigger = {
			name: "nightly",
			type: "schedule" as const,
			function: "send",
			cron: "0 3 * * *",
		};
		expect(
			templateConfigEdits([
				need(
					"functions/send.ts",
					{ triggers: [trigger] },
					{
						slug: "digest",
						route: "/send",
					},
				),
			]),
		).toEqual([
			{
				kind: "trigger",
				...trigger,
				function: "digest",
				functionPath: "/send",
			},
		]);
		expect(() =>
			templateConfigEdits([
				need(
					"functions/send.ts",
					{ triggers: [{ ...trigger, functionPath: "/run" }] },
					{ slug: "digest", route: "/send" },
				),
			]),
		).toThrow(/sets functionPath, but this template is a router/);
	});

	it("leaves out a functionPath of /", () => {
		expect(
			templateConfigEdits([
				need(
					"functions/index.ts",
					{
						triggers: [
							{
								name: "tick",
								type: "schedule",
								function: "ticker",
								cron: "* * * * *",
								functionPath: "/",
							},
						],
					},
					{ slug: "clock" },
				),
			]),
		).toEqual([
			{
				kind: "trigger",
				name: "tick",
				type: "schedule",
				function: "clock",
				cron: "* * * * *",
			},
		]);
	});
});

describe("planScaffold env", () => {
	it("carries each variable's required, defaulting to true", () => {
		const plan = planScaffold(
			{
				template: {
					id: "mailer",
					title: "Mailer",
					description: "Mailer",
					layout: "router",
					dependencies: [],
					environment: [
						{ name: "API_KEY", description: "Key" },
						{
							name: "REPLY_TO",
							description: "Reply-to",
							required: false,
						},
						{
							name: "SENTRY_DSN",
							description: "DSN",
							required: "default-branch",
						},
					],
				},
				sources: new Map([
					["functions/index.ts", "export default {};\n"],
				]),
				configs: new Map(),
			},
			[],
			"mailer",
		);
		expect(plan.functions[0]?.env).toEqual([
			{ name: "API_KEY", required: true },
			{ name: "REPLY_TO", required: false },
			{ name: "SENTRY_DSN", required: "default-branch" },
		]);
	});
});

describe("supportsDeclaredEnv", () => {
	it("needs @neon/config 1.13.0 or later, and assumes it when none is installed", () => {
		expect(supportsDeclaredEnv("1.12.9")).toBe(false);
		expect(supportsDeclaredEnv("0.9.1")).toBe(false);
		expect(supportsDeclaredEnv("1.13.0")).toBe(true);
		expect(supportsDeclaredEnv("2.0.0")).toBe(true);
		expect(supportsDeclaredEnv(undefined)).toBe(true);
	});
});

describe("installedConfigVersion", () => {
	let root: string;
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("reads the nearest node_modules/@neon/config", () => {
		root = mkdtempSync(join(tmpdir(), "neon-config-version-"));
		const pkg = join(root, "node_modules", "@neon", "config");
		mkdirSync(pkg, { recursive: true });
		writeFileSync(
			join(pkg, "package.json"),
			JSON.stringify({ name: "@neon/config", version: "1.12.0" }),
		);
		const app = join(root, "apps", "api");
		mkdirSync(app, { recursive: true });
		expect(installedConfigVersion(app)).toBe("1.12.0");
	});
});
