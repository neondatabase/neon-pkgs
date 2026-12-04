import { describe, expect, it } from "vitest";
import { type ScaffoldNeeds, templateConfigEdits } from "./scaffold";
import type { TemplateConfig } from "./template_config";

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
