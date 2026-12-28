import { describe, expect, it } from "vitest";

import {
	type ConfigEdit,
	declaredBucket,
	editNeonConfig,
	mergeNeonConfigs,
} from "./config_edit.js";
import { CONFIG_INIT_SERVICES, renderNeonConfig } from "./config_template.js";

const fn = (slug: string): ConfigEdit => ({
	kind: "function",
	slug,
	name: "Send Email",
	source: `./functions/${slug}.ts`,
});
const service = (
	name: "auth" | "data-api" | "search" | "ai-gateway",
): ConfigEdit => ({
	kind: "service",
	service: name,
});
const bucket = (name: string): ConfigEdit => ({
	kind: "bucket",
	name,
	access: "private",
});
const realtime = (
	enabled: boolean,
	allowedOrigins?: readonly string[],
): ConfigEdit =>
	enabled
		? {
				kind: "realtime",
				enabled: true,
				...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
			}
		: { kind: "realtime", enabled: false };

const STARTER = renderNeonConfig([]);

describe("editNeonConfig on the starter policy", () => {
	it("adds, configures, and disables Realtime under preview", () => {
		const enabled = editNeonConfig(
			STARTER,
			realtime(true, ["https://app.example.com"]),
		);
		expect(enabled.source).toContain(
			'  preview: {\n    realtime: { allowedOrigins: ["https://app.example.com"] },\n  },\n  // Branch policy',
		);

		const updated = editNeonConfig(
			enabled.source,
			realtime(true, ["http://localhost:3000"]),
		);
		expect(updated.source).toContain(
			'preview: {\n    realtime: { allowedOrigins: ["http://localhost:3000"] },\n  }',
		);

		const disabled = editNeonConfig(updated.source, realtime(false));
		expect(disabled.source).toContain("preview: {\n    realtime: false,");
	});

	it("adds Realtime to an existing preview block", () => {
		const source = `export default defineConfig({
  preview: {
    aiGateway: true,
  },
});
`;

		expect(
			editNeonConfig(source, realtime(true)).source,
		).toContain(`  preview: {
    aiGateway: true,
    realtime: true,
  },`);
	});

	it("preserves allowed origins when enable is called without new settings", () => {
		const configured = editNeonConfig(
			STARTER,
			realtime(true, ["https://app.example.com"]),
		).source;

		expect(editNeonConfig(configured, realtime(true))).toEqual({
			source: configured,
			changes: [],
		});
	});

	it("flips auth: false to true and touches nothing else", () => {
		const result = editNeonConfig(STARTER, service("auth"));

		expect(result.changes).toEqual(["set auth: false → true"]);
		expect(result.source).toBe(
			STARTER.replace("auth: false", "auth: true"),
		);
	});

	it("puts a new service above the branch policy and its heading comment", () => {
		const { source, changes } = editNeonConfig(
			STARTER,
			service("ai-gateway"),
		);

		expect(changes).toEqual(["added aiGateway: true"]);
		expect(source).toContain(
			`  auth: false,
  aiGateway: true,
  // Branch policy: per-branch tuning
  branch: (branch) => {`,
		);
	});

	it("declares a function's env with value and required", () => {
		const sendemail = {
			kind: "function",
			slug: "sendemail",
			name: "Send Email",
			source: "./functions/sendemail.ts",
			env: [
				{ name: "RESEND_API_KEY", required: true },
				{ name: "RESEND_REPLY_TO", required: false },
				{ name: "SENTRY_DSN", required: "default-branch" },
			],
		} as const;
		const { source } = editNeonConfig(STARTER, sendemail);
		expect(source).toContain(
			'sendemail: { name: "Send Email", source: "./functions/sendemail.ts", env: { RESEND_API_KEY: { value: process.env.RESEND_API_KEY, required: true }, RESEND_REPLY_TO: { value: process.env.RESEND_REPLY_TO, required: false }, SENTRY_DSN: { value: process.env.SENTRY_DSN, required: "default-branch" } } },',
		);
	});

	it("reads env from process.env for an @neon/config without declarations", () => {
		const sendemail = {
			kind: "function",
			slug: "sendemail",
			name: "Send Email",
			source: "./functions/sendemail.ts",
			env: [{ name: "RESEND_API_KEY", required: true }],
			envForm: "process-env",
		} as const;
		const ts = editNeonConfig(STARTER, sendemail);
		expect(ts.source).toContain(
			'sendemail: { name: "Send Email", source: "./functions/sendemail.ts", env: { RESEND_API_KEY: process.env.RESEND_API_KEY! } },',
		);
		const js = editNeonConfig(STARTER, { ...sendemail, typescript: false });
		expect(js.source).toContain(
			"env: { RESEND_API_KEY: process.env.RESEND_API_KEY } },",
		);
	});

	it("creates the functions block in the starter order", () => {
		const { source, changes } = editNeonConfig(STARTER, fn("sendemail"));

		expect(changes).toEqual(["added functions.sendemail"]);
		expect(source).toContain(
			`  auth: false,
  functions: {
    sendemail: { name: "Send Email", source: "./functions/sendemail.ts" },
  },
  // Branch policy: per-branch tuning`,
		);
	});

	it("creates the buckets block and quotes names that are not identifiers", () => {
		const { source } = editNeonConfig(STARTER, bucket("user-uploads"));

		expect(source).toContain(
			`  buckets: {
    "user-uploads": { access: "private" },
  },
`,
		);
	});

	it("puts search after dataApi and before aiGateway", () => {
		const withDataApi = editNeonConfig(STARTER, service("data-api")).source;
		const withGateway = editNeonConfig(
			withDataApi,
			service("ai-gateway"),
		).source;
		const { source, changes } = editNeonConfig(
			withGateway,
			service("search"),
		);

		expect(changes).toEqual(["added search: true"]);
		expect(source).toContain(`  auth: true,
  dataApi: true,
  search: true,
  aiGateway: true,`);
	});

	it.each([
		["search: false,", "search: true,", "set search: false → true"],
		[
			"search: { enabled: false },",
			"search: { enabled: true },",
			"set search.enabled: false → true",
		],
	])("flips %s on", (declared, expected, change) => {
		const source = STARTER.replace(
			"auth: false,",
			`auth: false,\n  ${declared}`,
		);
		const result = editNeonConfig(source, service("search"));

		expect(result.changes).toEqual([change]);
		expect(result.source).toBe(source.replace(declared, expected));
	});

	it("data-api enables auth too, in that order", () => {
		const { source, changes } = editNeonConfig(
			STARTER,
			service("data-api"),
		);

		expect(changes).toEqual([
			"set auth: false → true",
			"added dataApi: true",
		]);
		expect(source).toContain(`  auth: true,
  dataApi: true,
  // Branch policy`);
	});

	it("is a no-op when run twice", () => {
		for (const edit of [
			realtime(true),
			service("auth"),
			service("data-api"),
			service("search"),
			service("ai-gateway"),
			fn("sendemail"),
			bucket("assets"),
		]) {
			const first = editNeonConfig(STARTER, edit);
			const second = editNeonConfig(first.source, edit);
			expect(second.changes).toEqual([]);
			expect(second.source).toBe(first.source);
		}
	});
});

describe("editNeonConfig on a file that declares services already", () => {
	const FULL = renderNeonConfig(CONFIG_INIT_SERVICES);

	it("appends a function to the existing functions object", () => {
		const { source } = editNeonConfig(FULL, fn("sendemail"));

		expect(source).toContain(
			`  functions: {
    hello: { name: "Hello World", source: "./hello.ts" },
    sendemail: { name: "Send Email", source: "./functions/sendemail.ts" },
  },`,
		);
	});

	it("reports an enabled service as already declared", () => {
		expect(editNeonConfig(FULL, service("auth")).changes).toEqual([]);
		expect(editNeonConfig(FULL, service("ai-gateway")).changes).toEqual([]);
	});

	it("reports an existing function or bucket as already declared", () => {
		expect(editNeonConfig(FULL, fn("hello")).changes).toEqual([]);
		expect(editNeonConfig(FULL, bucket("uploads")).changes).toEqual([]);
	});
});

describe("editNeonConfig layouts", () => {
	it("adds a comma after a last property that lacks one, keeping its trailing comment", () => {
		const source = `import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  auth: true // login
});
`;
		expect(
			editNeonConfig(source, service("ai-gateway")).source,
		).toBe(`import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  auth: true, // login
  aiGateway: true,
});
`);
	});

	it("fills an empty defineConfig({})", () => {
		const source = `export default defineConfig({});\n`;

		expect(editNeonConfig(source, service("auth")).source).toBe(
			`export default defineConfig({
  auth: true,
});\n`,
		);
	});

	it("fills an empty functions object", () => {
		const source = `export default defineConfig({
  functions: {},
});
`;
		expect(
			editNeonConfig(source, fn("a")).source,
		).toBe(`export default defineConfig({
  functions: {
    a: { name: "Send Email", source: "./functions/a.ts" },
  },
});
`);
	});

	it("keeps tabs and CRLF line endings", () => {
		const source =
			"export default defineConfig({\r\n\tauth: false,\r\n\tbranch: () => ({}),\r\n});\r\n";

		expect(editNeonConfig(source, service("ai-gateway")).source).toBe(
			"export default defineConfig({\r\n\tauth: false,\r\n\taiGateway: true,\r\n\tbranch: () => ({}),\r\n});\r\n",
		);
	});

	it("edits a plain export default object", () => {
		const source = `export default {\n  auth: false,\n};\n`;

		expect(editNeonConfig(source, service("auth")).source).toBe(
			`export default {\n  auth: true,\n};\n`,
		);
	});

	it("enables the object form of a toggle", () => {
		const source = `export default defineConfig({
  auth: { enabled: false },
});
`;
		const { source: next, changes } = editNeonConfig(
			source,
			service("auth"),
		);

		expect(changes).toEqual(["set auth.enabled: false → true"]);
		expect(next).toContain("auth: { enabled: true }");
	});

	it("does not touch an object toggle that is already on", () => {
		const source = `export default defineConfig({\n  auth: {},\n});\n`;

		expect(editNeonConfig(source, service("auth")).changes).toEqual([]);
	});

	it("data-api leaves auth alone when the provider is external", () => {
		const source = `export default defineConfig({
  dataApi: false,
});
`;
		const external = `export default defineConfig({
  dataApi: { authProvider: "external", jwksUrl: "https://idp.test/jwks" },
});
`;

		expect(editNeonConfig(source, service("data-api")).changes).toEqual([
			"added auth: true",
			"set dataApi: false → true",
		]);
		expect(editNeonConfig(external, service("data-api")).changes).toEqual(
			[],
		);
	});

	it("is not fooled by braces, commas, and comment markers inside strings, templates, and regexes", () => {
		const source = `import { defineConfig } from "@neon/config/v1";

const pattern = /[}{,]\\/\\*/g;
export default defineConfig({
  // auth: true, }
  auth: false,
  functions: {
    tricky: {
      name: "a } , { // b",
      source: \`./\${"}"}/tricky.ts\`,
    },
  },
  branch: (branch) => {
    const re = /}\\//;
    const nested = \`x\${\`y\${1}\`}// not a comment {\`;
    return branch.name.replace(re, "}") ? { ttl: "1d" } : {};
  },
});
`;
		const { source: next } = editNeonConfig(source, fn("other"));

		expect(
			next,
		).toContain(`    other: { name: "Send Email", source: "./functions/other.ts" },
  },
  branch: (branch) => {`);
		expect(editNeonConfig(next, service("auth")).source).toContain(
			"  auth: true,",
		);
	});
});

describe("editNeonConfig refusals", () => {
	it("refuses a one-line object and prints what to add", () => {
		const source = `export default defineConfig({ auth: true });\n`;

		expect(() => editNeonConfig(source, service("ai-gateway"))).toThrow(
			/one property per line[\s\S]*aiGateway: true,/,
		);
	});

	it("refuses a service declared under the deprecated preview block", () => {
		const source = `export default defineConfig({
  preview: {
    aiGateway: true,
  },
});
`;

		expect(() => editNeonConfig(source, service("ai-gateway"))).toThrow(
			/deprecated `preview` block/,
		);
	});

	it("refuses a toggle set to an expression", () => {
		const source = `export default defineConfig({
  auth: process.env.AUTH === "1",
});
`;

		expect(() => editNeonConfig(source, service("auth"))).toThrow(
			/auth is set to an expression/,
		);
	});

	it("refuses a preview value that is not an object literal", () => {
		const source = `export default defineConfig({
  preview: sharedPreview,
});
`;

		expect(() => editNeonConfig(source, realtime(true))).toThrow(
			/preview is set to an expression, not an object literal/,
		);
	});

	it("refuses a functions value that is not an object literal", () => {
		const source = `export default defineConfig({
  functions: shared,
});
`;

		expect(() => editNeonConfig(source, fn("a"))).toThrow(
			/functions is not an object literal/,
		);
	});

	it("refuses a config that is not an object literal", () => {
		expect(() =>
			editNeonConfig(
				`export default defineConfig(base);\n`,
				service("auth"),
			),
		).toThrow(/not called with an object literal/);
		expect(() =>
			editNeonConfig(`export default 1;\n`, service("auth")),
		).toThrow(/no defineConfig/);
	});

	// Each of these edits parses as a plain object to a text scanner but changes what the
	// file evaluates to, or writes a file that no longer parses.
	it("does not read commas inside a template interpolation as property separators", () => {
		const source = `export default defineConfig({
  auth: \`\${true,
  branch
}\` === "true",
});
`;

		expect(editNeonConfig(source, service("ai-gateway")).source).toBe(
			source.replace("\n});", "\n  aiGateway: true,\n});"),
		);
	});

	it("refuses a trailing comma on a line of its own", () => {
		const source = `export default defineConfig({
  auth: false
  ,
});
`;

		expect(() => editNeonConfig(source, service("ai-gateway"))).toThrow(
			/trailing comma on a line of its own/,
		);
	});

	it("refuses a spread or a repeated property that could override the edit", () => {
		expect(() =>
			editNeonConfig(
				`const rest = { auth: false };
export default defineConfig({
  auth: false,
  ...rest,
});
`,
				service("data-api"),
			),
		).toThrow(/spread, computed, or repeated property/);
		expect(() =>
			editNeonConfig(
				`export default defineConfig({
  auth: false,
  auth: false,
});
`,
				service("auth"),
			),
		).toThrow(/spread, computed, or repeated property/);
	});

	it("refuses a preview that is not an object literal", () => {
		const source = `const preview = { aiGateway: true };
export default defineConfig({
  auth: false,
  preview,
});
`;

		expect(() => editNeonConfig(source, service("ai-gateway"))).toThrow(
			/preview is not an object literal/,
		);
	});

	it("refuses a file with more than one config object", () => {
		const source = `const unused = defineConfig({
  auth: false,
});
export default defineConfig({
  auth: false,
});
`;

		expect(() => editNeonConfig(source, service("auth"))).toThrow(
			/more than one config object/,
		);
	});

	it('reads `authProvider: "external" as const` as external and refuses other expressions', () => {
		const external = `export default defineConfig({
  auth: false,
  dataApi: {
    authProvider: "external" as const,
    jwksUrl: "https://idp.test/jwks",
  },
});
`;

		expect(editNeonConfig(external, service("data-api")).changes).toEqual(
			[],
		);
		expect(() =>
			editNeonConfig(
				external.replace('"external" as const', "provider"),
				service("data-api"),
			),
		).toThrow(/authProvider is set to an expression/);
	});

	it("refuses source it cannot scan", () => {
		expect(() =>
			editNeonConfig(
				`export default defineConfig({ auth: "x\n`,
				service("auth"),
			),
		).toThrow(/unterminated string/);
	});
});

describe("mergeNeonConfigs", () => {
	const app = `import { defineConfig } from "@neon/config/v1";

const source = "functions/api.ts";

export default defineConfig({
  auth: true,
  functions: {
    api: { name: "API", source },
  },
});
`;

	it("adds what only init declares and keeps the template's code", () => {
		const merged = mergeNeonConfigs(
			app,
			renderNeonConfig([
				"postgres",
				"functions",
				"object-storage",
				"ai-gateway",
			]),
		);
		expect(merged).toContain('const source = "functions/api.ts";');
		expect(merged).toContain(`  auth: true,
  aiGateway: true,
  functions: {
    api: { name: "API", source },
    hello: { name: "Hello World", source: "./hello.ts" },
  },
  buckets: {
    // "private" is the default; use "public_read" for anonymous reads
    uploads: { access: "private" },
  },
  branch: (branch) => {
    if (branch.isDefault) {`);
		expect(mergeNeonConfigs(merged, renderNeonConfig(["functions"]))).toBe(
			merged,
		);
	});

	it("keeps the template's branch policy over the starter one", () => {
		const own = app.replace(
			"  auth: true,",
			'  auth: true,\n  branch: () => ({ ttl: "1d" }),',
		);
		expect(mergeNeonConfigs(own, renderNeonConfig([]))).toBe(own);
	});

	it("turns on what the template turns off, and never the reverse", () => {
		const off = app.replace("auth: true", "auth: false");
		expect(mergeNeonConfigs(off, renderNeonConfig(["auth"]))).toContain(
			"  auth: true,",
		);
		expect(
			mergeNeonConfigs(
				app.replace("auth: true", "auth: { enabled: false }"),
				renderNeonConfig(["data-api"]),
			),
		).toContain("  auth: { enabled: true },\n  dataApi: true,");
		expect(mergeNeonConfigs(app, renderNeonConfig([]))).toContain(
			"  auth: true,",
		);
	});

	it("refuses a name both declare differently", () => {
		const seeded = `import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  buckets: {
    files: { access: "public_read" },
  },
});
`;
		const template = seeded.replace("public_read", "private");
		expect(() => mergeNeonConfigs(template, seeded)).toThrow(
			"Both neon.ts files declare buckets.files, in different ways.",
		);
	});
});

describe("declaredBucket", () => {
	const declare = (bucket: string) =>
		`export default { buckets: { other: { access: "public_read" }, photos: ${bucket} } };`;

	it.each([
		["{}", "private"],
		['{ access: "private" }', "private"],
		["{ 'access': 'private', }", "private"],
		['{ access: "public_read" }', "other"],
		['open ? { access: "public_read" } : {}', "other"],
		["{ access }", "other"],
		["shared", "other"],
	])("reads %s as %s", (bucket, expected) => {
		expect(declaredBucket(declare(bucket), "photos")).toBe(expected);
	});

	it("reads buckets under preview", () => {
		const source =
			'export default { preview: { buckets: { photos: { access: "public_read" } } } };';
		expect(declaredBucket(source, "photos")).toBe("other");
	});

	it("finds no bucket that is not declared", () => {
		expect(declaredBucket(declare("{}"), "files")).toBeUndefined();
		expect(declaredBucket("export default {};", "files")).toBeUndefined();
	});
});
