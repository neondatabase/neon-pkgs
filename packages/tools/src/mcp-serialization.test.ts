import {
	Client as ClientV2,
	InMemoryTransport as InMemoryTransportV2,
} from "@modelcontextprotocol/client";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk-v1/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk-v1/inMemory.js";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk-v1/server/mcp.js";
import { McpServer as McpServerV2 } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, test } from "vitest";
import * as z from "zod";
import { createNeonTools, toolIds } from "./index.js";
import type { NeonTool } from "./lib/operation.js";
import { registerNeonTools as registerNeonToolsV2 } from "./mcp.js";
import { registerNeonTools as registerNeonToolsV1 } from "./mcp-v1.js";

const closeables: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
	await Promise.all(closeables.splice(0).map((value) => value.close()));
});

const adapters = [
	{
		version: "v1",
		connect: async (tools: Record<string, NeonTool>) => {
			const server = new McpServerV1({ name: "test", version: "1.0.0" });
			const client = new ClientV1({ name: "test", version: "1.0.0" });
			closeables.push(client, server);
			registerNeonToolsV1(server, tools);
			const [ct, st] = InMemoryTransportV1.createLinkedPair();
			await Promise.all([server.connect(st), client.connect(ct)]);
			return client;
		},
	},
	{
		version: "v2",
		connect: async (tools: Record<string, NeonTool>) => {
			const server = new McpServerV2({ name: "test", version: "1.0.0" });
			const client = new ClientV2({ name: "test", version: "1.0.0" });
			closeables.push(client, server);
			registerNeonToolsV2(server, tools);
			const [ct, st] = InMemoryTransportV2.createLinkedPair();
			await Promise.all([server.connect(st), client.connect(ct)]);
			return client;
		},
	},
];

const effectiveAnnotations = (
	annotations: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	} = {},
) => ({
	readOnlyHint: annotations.readOnlyHint ?? false,
	destructiveHint: annotations.destructiveHint ?? true,
	idempotentHint: annotations.idempotentHint ?? false,
	openWorldHint: annotations.openWorldHint ?? true,
});

describe.each(adapters)("MCP $version serialization", ({ connect }) => {
	test("preserves every tool's effective advisory hints and approval metadata", async () => {
		const catalog = createNeonTools({ apiKey: "test-key", tools: toolIds });
		const before = JSON.stringify(catalog);
		const internal = new Map<string, NeonTool>(
			Object.values(catalog).map((tool) => [tool.id, tool]),
		);
		const client = await connect(catalog);
		const listed = [];
		let cursor: string | undefined;
		do {
			const page = await client.listTools(cursor ? { cursor } : {});
			listed.push(...page.tools);
			cursor = page.nextCursor;
		} while (cursor);

		expect(listed.map((tool) => tool.name).sort()).toEqual(
			[...internal.keys()].sort(),
		);
		expect(
			Object.values(catalog).some(
				(tool) => tool.annotations.readOnlyHint,
			),
		).toBe(true);
		expect(
			Object.values(catalog).some(
				(tool) => !tool.annotations.readOnlyHint,
			),
		).toBe(true);
		for (const published of listed) {
			const tool = internal.get(published.name);
			if (tool === undefined) throw new Error(published.name);
			const { readOnlyHint, ...otherHints } = tool.annotations;
			expect(published.annotations, tool.id).toEqual(
				readOnlyHint ? tool.annotations : otherHints,
			);
			expect(
				effectiveAnnotations(published.annotations),
				tool.id,
			).toEqual(effectiveAnnotations(tool.annotations));
			expect(published._meta, tool.id).toEqual({
				"neon/requiresApproval": tool.requiresApproval,
			});
			expect(published.title, tool.id).toBe(tool.title);
			expect(published.description, tool.id).toBe(tool.description);
		}
		expect(JSON.stringify(catalog)).toBe(before);
	});

	test("validates nullable nested arrays through the published schema and real calls", async () => {
		const base = createNeonTools({ tools: ["projects.list"] })[
			"projects.list"
		];
		let data: unknown;
		const tool: NeonTool = {
			...base,
			id: "nullable_arrays",
			outputSchema: z
				.array(z.array(z.enum(["a", "b"])).nullable())
				.nullable()
				.describe("Codes grouped by source."),
			execute: async () => ({ data }),
		};
		const client = await connect({ nullable_arrays: tool });
		const listed = await client.listTools();
		const json = z
			.looseObject({ type: z.literal("object") })
			.parse(listed.tools[0].outputSchema);
		const validator = z.fromJSONSchema(json);
		// v1 converts JSON Schema back to Zod and may re-expand nullable types.
		expect(JSON.stringify(json)).toContain("Codes grouped by source.");
		for (const sample of [
			{ data: null, valid: true },
			{ data: [], valid: true },
			{ data: [null, [], ["a", "b"]], valid: true },
			{ data: "array", valid: false },
			{ data: [1], valid: false },
			{ data: [["c"]], valid: false },
			{ data: [["a", null]], valid: false },
		]) {
			data = sample.data;
			expect(
				validator.safeParse({ data }).success,
				JSON.stringify(data),
			).toBe(sample.valid);
			const called = await client.callTool({
				name: tool.id,
				arguments: {},
			});
			if (sample.valid) {
				expect(called.isError).toBeFalsy();
				expect(called.structuredContent).toEqual({ data });
				expect(called.content).toEqual([
					{ type: "text", text: JSON.stringify({ data }) },
				]);
			} else {
				expect(called.isError).toBe(true);
				expect(JSON.stringify(called.content)).toContain(
					"Output validation error",
				);
			}
		}
	});
});
