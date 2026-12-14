import { describe, expect, it } from "vitest";
import { parseTemplateConfig, TemplateConfigError } from "./template_config";

const config = (
	body: string,
) => `import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: { job: { name: "Job", source: "./job.ts" } },
${body}
});
`;

describe("parseTemplateConfig", () => {
	it("reads services, buckets, and triggers as data", () => {
		expect(
			parseTemplateConfig(
				config(`	// The model call goes through the gateway.
	aiGateway: true,
	auth: false,
	buckets: { files: {}, 'shared': { access: "public_read" } },
	triggers: {
		nightly: { type: "schedule", function: "job", cron: "0 3 * * *", enabled: false },
	},`),
			),
		).toEqual({
			auth: false,
			dataApi: false,
			aiGateway: true,
			realtime: false,
			buckets: [
				{ name: "files" },
				{ name: "shared", access: "public_read" },
			],
			triggers: [
				{
					name: "nightly",
					type: "schedule",
					function: "job",
					cron: "0 3 * * *",
					enabled: false,
				},
			],
		});
	});

	it.each([
		[
			"an environment variable",
			"\tauth: process.env.AUTH === 'on',",
			/line 5 sets `process\.env/,
		],
		["a spread", "\t...shared,", /line 5 is a spread/],
		[
			"a template literal",
			"\tbuckets: { [`files`]: {} },",
			/line 5 is a spread, shorthand/,
		],
		[
			"a branch closure",
			'\tbranch: { ttl: "7d" },',
			/can declare .*, not branch/,
		],
		[
			"a service object",
			"\tauth: { enabled: true },",
			/auth must be true or false/,
		],
		[
			"preview settings other than realtime",
			"\tpreview: { functions: {} },",
			/preview can only set realtime/,
		],
	])("refuses %s", (_, body, message) => {
		expect(() => parseTemplateConfig(config(body))).toThrow(message);
	});

	it("reads a string that holds the other quote", () => {
		expect(() =>
			parseTemplateConfig(`import { defineConfig } from "@neon/config/v1";
export default defineConfig({
	functions: { job: { name: "Today's digest", source: "./job.ts" } },
});
`),
		).not.toThrow();
	});

	it("refuses a __proto__ key instead of setting a prototype", () => {
		expect(() =>
			parseTemplateConfig(
				config('\tbuckets: { __proto__: { access: "public_read" } },'),
			),
		).toThrow(TemplateConfigError);
	});

	it("refuses objects nested deeper than any neon.ts", () => {
		const nested = `${"{ a: ".repeat(20)}true${" }".repeat(20)}`;
		expect(() =>
			parseTemplateConfig(config(`\tbuckets: ${nested},`)),
		).toThrow(/nests objects more than 16 deep/);
	});

	it("refuses a trigger the schema rejects", () => {
		expect(() =>
			parseTemplateConfig(
				config(`	triggers: {
		upload: { type: "storage_object_created", function: "job", bucket: "files" },
	},`),
			),
		).toThrow(/references bucket "files", which is not declared/);
	});

	it("needs exactly one function", () => {
		expect(() =>
			parseTemplateConfig(`import { defineConfig } from "@neon/config/v1";
export default defineConfig({ aiGateway: true });
`),
		).toThrow(/exactly one function/);
	});
});
