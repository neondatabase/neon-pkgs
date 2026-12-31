import { describe, expect, test } from "vitest";
import * as z from "zod";
import {
	compactJsonSchema,
	toMcpInputSchema,
	toMcpOutputJsonSchema,
	toMcpOutputSchema,
} from "./mcp-json-schema.js";

describe("compactJsonSchema", () => {
	test("drops root $schema and keeps field descriptions", () => {
		const schema = {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			description: "Create a record.",
			properties: {
				description: {
					type: "string",
					description: "Human-readable summary.",
				},
				name: { type: "string", description: "Display name." },
			},
			required: ["description"],
			additionalProperties: false,
		};

		expect(compactJsonSchema(schema)).toEqual({
			type: "object",
			description: "Create a record.",
			properties: {
				description: {
					type: "string",
					description: "Human-readable summary.",
				},
				name: { type: "string", description: "Display name." },
			},
			required: ["description"],
			additionalProperties: false,
		});
	});
});

describe("toMcpInputSchema", () => {
	test("advertises compact JSON Schema and still validates", async () => {
		const schema = z.strictObject({
			limit: z.number().int(),
			description: z
				.string()
				.describe("Human-readable summary.")
				.optional(),
		});
		const mcpSchema = toMcpInputSchema(schema);
		const json = mcpSchema["~standard"].jsonSchema.input();

		expect(json).toMatchObject({
			type: "object",
			properties: {
				limit: { type: "integer" },
				description: {
					type: "string",
					description: "Human-readable summary.",
				},
			},
			required: ["limit"],
		});
		expect(json).not.toHaveProperty("$schema");

		const valid = await mcpSchema["~standard"].validate({ limit: 1 });
		expect(valid).toMatchObject({ value: { limit: 1 } });

		const invalid = await mcpSchema["~standard"].validate({ limit: "one" });
		expect(invalid).toMatchObject({ issues: expect.any(Array) });
	});

	test("publishes Z$ for Zod's default datetime pattern and validates the full format", async () => {
		const schema = z.strictObject({
			expires_at: z.iso.datetime().optional(),
			nested: z
				.strictObject({ at: z.iso.datetime().nullable() })
				.optional(),
			with_offset: z.iso.datetime({ offset: true }).optional(),
			custom: z.string().regex(/^a+$/).optional(),
		});
		const mcpSchema = toMcpInputSchema(schema);
		const json = mcpSchema["~standard"].jsonSchema.input();
		const raw = z.toJSONSchema(schema, { io: "input" }) as {
			properties: Record<string, unknown>;
		};

		expect(json).toMatchObject({
			properties: {
				expires_at: {
					type: "string",
					format: "date-time",
					pattern: "Z$",
				},
				nested: {
					properties: {
						at: {
							anyOf: [
								{
									type: "string",
									format: "date-time",
									pattern: "Z$",
								},
								{ type: "null" },
							],
						},
					},
				},
				with_offset: raw.properties.with_offset,
				custom: raw.properties.custom,
			},
		});

		for (const expires_at of [
			"2026-02-30T00:00:00Z",
			"2026-01-01T00:00:00-08:00",
			"tomorrow",
		]) {
			expect(
				await mcpSchema["~standard"].validate({ expires_at }),
			).toMatchObject({ issues: expect.any(Array) });
		}
		expect(
			await mcpSchema["~standard"].validate({
				expires_at: "2026-01-01T00:00:00Z",
			}),
		).toMatchObject({ value: { expires_at: "2026-01-01T00:00:00Z" } });
	});

	test("leaves out Zod's safe-integer bounds and validates them", async () => {
		const schema = z.strictObject({
			count: z.int().optional(),
			seconds: z.int().gte(0).optional(),
			limit: z.int().gte(1).lte(100).optional(),
			ratio: z.number().optional(),
		});
		const mcpSchema = toMcpInputSchema(schema);
		const json = mcpSchema["~standard"].jsonSchema.input();

		expect(json).toMatchObject({
			properties: {
				count: { type: "integer" },
				seconds: { type: "integer", minimum: 0 },
				limit: { type: "integer", minimum: 1, maximum: 100 },
				ratio: { type: "number" },
			},
		});
		expect(JSON.stringify(json)).not.toContain(
			String(Number.MAX_SAFE_INTEGER),
		);
		expect(
			await mcpSchema["~standard"].validate({
				count: Number.MAX_SAFE_INTEGER + 2,
			}),
		).toMatchObject({ issues: expect.any(Array) });
	});

	test("leaves inputs named format or pattern and datetime defaults alone", () => {
		const at = "2026-01-01T00:00:00Z";
		const schema = z.strictObject({
			format: z.string().default("date-time"),
			pattern: z.string().optional(),
			since: z.iso.datetime().default(at),
		});
		const json = toMcpInputSchema(schema)["~standard"].jsonSchema.input();

		expect(json).toMatchObject({
			properties: {
				format: { type: "string", default: "date-time" },
				pattern: { type: "string" },
				since: {
					type: "string",
					format: "date-time",
					pattern: "Z$",
					default: at,
				},
			},
		});
	});

	test("Zod's default datetime pattern only accepts a Z offset", () => {
		const pattern = z.toJSONSchema(z.iso.datetime()).pattern;
		expect(pattern).toEqual(expect.any(String));
		const regex = new RegExp(pattern as string);
		expect(regex.test("2026-01-01T00:00:00Z")).toBe(true);
		expect(regex.test("2026-01-01T00:00:00.123Z")).toBe(true);
		expect(regex.test("2026-01-01T00:00:00+01:00")).toBe(false);
		expect(regex.test("2026-01-01T00:00:00")).toBe(false);
	});
});

describe("toMcpOutputJsonSchema", () => {
	const branch = z.looseObject({
		id: z.string().describe("Branch id."),
		parent_id: z.string().describe("Parent branch id.").nullish(),
		settings: z
			.looseObject({ ttl: z.number().min(0), owner: z.string() })
			.nullish(),
	});

	test("wraps data and types its fields, one level deep", () => {
		expect(toMcpOutputJsonSchema(z.array(branch))).toEqual({
			type: "object",
			properties: {
				data: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string", description: "Branch id." },
							parent_id: {
								type: ["string", "null"],
								description: "Parent branch id.",
							},
							settings: { type: ["object", "null"] },
						},
						required: ["id"],
					},
				},
			},
			required: ["data"],
		});
	});

	test("omits fields the host strips, at every level", () => {
		const connection = z.looseObject({
			branch: branch.extend({ password: z.string() }),
			connectionString: z.string(),
		});
		expect(
			toMcpOutputJsonSchema(z.array(connection), {
				omit: ["connectionString", "password"],
			}).properties,
		).toEqual({
			data: {
				type: "array",
				items: {
					type: "object",
					properties: { branch: { type: "object" } },
					required: ["branch"],
				},
			},
		});
		expect(
			toMcpOutputJsonSchema(branch.extend({ password: z.string() }), {
				omit: ["password"],
			}),
		).toEqual(toMcpOutputJsonSchema(branch));
	});

	test("keeps unions of objects and scalar data", () => {
		expect(
			toMcpOutputJsonSchema(
				z.union([
					z.looseObject({ a: z.string() }),
					z.looseObject({ b: z.number() }),
				]),
			).properties,
		).toEqual({
			data: {
				anyOf: [
					{
						type: "object",
						properties: { a: { type: "string" } },
						required: ["a"],
					},
					{
						type: "object",
						properties: { b: { type: "number" } },
						required: ["b"],
					},
				],
			},
		});
		expect(toMcpOutputJsonSchema(z.null()).properties).toEqual({
			data: { type: "null" },
		});
	});

	test("shares nullable array items and preserves descriptions and item constraints", () => {
		const schema = z.looseObject({
			codes: z
				.array(z.enum(["a", "b"]))
				.nullable()
				.describe("Codes."),
		});
		expect(toMcpOutputJsonSchema(schema).properties).toEqual({
			data: {
				type: "object",
				properties: {
					codes: {
						description: "Codes.",
						type: ["array", "null"],
						items: { type: "string", enum: ["a", "b"] },
					},
				},
				required: ["codes"],
			},
		});
		expect(
			toMcpOutputJsonSchema(z.union([z.null(), z.array(z.string())]))
				.properties,
		).toEqual({
			data: { type: ["array", "null"], items: { type: "string" } },
		});
	});

	test("keeps competing array items, additional alternatives, and constrained null unions", () => {
		for (const schema of [
			z.union([z.array(z.string()), z.array(z.number()), z.null()]),
			z.union([z.array(z.string()), z.string(), z.null()]),
			z.union([z.array(z.string()), z.literal(null)]),
		]) {
			const json = toMcpOutputJsonSchema(schema);
			expect(json.properties).toMatchObject({
				data: { anyOf: expect.any(Array) },
			});
		}
	});

	test("compacts nullable objects, nested nullable arrays, and const types", async () => {
		const nullableObject = toMcpOutputSchema(
			z.looseObject({ id: z.string() }).nullable(),
		)["~standard"];
		expect(nullableObject.jsonSchema.output().properties).toEqual({
			data: {
				type: ["object", "null"],
				properties: { id: { type: "string" } },
				required: ["id"],
			},
		});
		expect(await nullableObject.validate({ data: null })).toEqual({
			value: { data: null },
		});
		expect(await nullableObject.validate({ data: { id: "br-1" } })).toEqual(
			{ value: { data: { id: "br-1" } } },
		);
		expect(
			await nullableObject.validate({ data: { id: 1 } }),
		).toHaveProperty("issues");

		const nestedNullableArray = toMcpOutputJsonSchema(
			z.union([z.array(z.string()).nullable(), z.null()]),
		);
		expect(nestedNullableArray.properties).toEqual({
			data: { type: ["array", "null"], items: { type: "string" } },
		});

		const constField = toMcpOutputSchema(
			z.looseObject({ enabled: z.literal(true) }),
		)["~standard"];
		expect(constField.jsonSchema.output().properties).toEqual({
			data: {
				type: "object",
				properties: { enabled: { const: true } },
				required: ["enabled"],
			},
		});
		expect(await constField.validate({ data: { enabled: true } })).toEqual({
			value: { data: { enabled: true } },
		});
		expect(
			await constField.validate({ data: { enabled: false } }),
		).toHaveProperty("issues");
	});
});

describe("toMcpOutputSchema", () => {
	const mcpSchema = toMcpOutputSchema(
		z.looseObject({
			id: z.string(),
			settings: z.looseObject({ ttl: z.number() }),
		}),
	);

	test("accepts fields the schema does not list and returns content unchanged", async () => {
		const content = {
			data: {
				id: "br-1",
				settings: { ttl: "deep values are not checked" },
				extra: 1,
			},
		};
		expect(await mcpSchema["~standard"].validate(content)).toEqual({
			value: content,
		});
	});

	test("rejects a missing or mistyped top-level field", async () => {
		expect(
			await mcpSchema["~standard"].validate({ data: { settings: {} } }),
		).toMatchObject({ issues: expect.any(Array) });
		expect(
			await mcpSchema["~standard"].validate({
				data: { id: 1, settings: {} },
			}),
		).toMatchObject({ issues: expect.any(Array) });
	});

	test.each([
		{ data: null, valid: true },
		{ data: [], valid: true },
		{ data: [null, [], ["a", "b"]], valid: true },
		{ data: "array", valid: false },
		{ data: [1], valid: false },
		{ data: [["c"]], valid: false },
		{ data: [["a", null]], valid: false },
	])("validates nullable nested arrays: $data", async ({ data, valid }) => {
		const schema = toMcpOutputSchema(
			z.array(z.array(z.enum(["a", "b"])).nullable()).nullable(),
		);
		const original = z.fromJSONSchema({
			type: "object",
			properties: {
				data: {
					anyOf: [
						{
							type: "array",
							items: {
								anyOf: [
									{
										type: "array",
										items: {
											type: "string",
											enum: ["a", "b"],
										},
									},
									{ type: "null" },
								],
							},
						},
						{ type: "null" },
					],
				},
			},
			required: ["data"],
		});
		const content = { data };
		expect(original.safeParse(content).success).toBe(valid);
		const result = await schema["~standard"].validate(content);
		if (valid) {
			expect(result).toEqual({ value: content });
			expect((result as { value: unknown }).value).toBe(content);
		} else {
			expect(result).toMatchObject({ issues: expect.any(Array) });
		}
	});
});
