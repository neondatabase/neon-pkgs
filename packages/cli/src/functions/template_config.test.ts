import { describe, expect, it } from "vitest";
import { parseTemplateConfig } from "./template_config";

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
