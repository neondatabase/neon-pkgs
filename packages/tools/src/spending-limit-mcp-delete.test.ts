import { readFileSync } from "node:fs";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, test } from "vitest";
import { createNeonTools } from "./index.js";
import { registerNeonTools } from "./mcp.js";

const mcpToolNames: Record<string, string> = JSON.parse(
	readFileSync(
		new URL("../scripts/mcp-tool-names.json", import.meta.url),
		"utf8",
	),
);
const selectors = [
	"organizations.spendingLimit.get",
	"organizations.spendingLimit.set",
	"organizations.spendingLimit.disable",
	"organizations.spendingLimit.delete",
] as const;
const names = Object.fromEntries(
	Object.entries(mcpToolNames)
		.filter(([, selector]) => selectors.some((id) => id === selector))
		.map(([name, selector]) => [selector, name]),
);
const closeables: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
	await Promise.all(closeables.splice(0).map((value) => value.close()));
});

const setup = async (
	options: { readOnly?: boolean; denied?: boolean } = {},
) => {
	const requests: Request[] = [];
	const tools = createNeonTools({
		apiKey: "test-key",
		baseUrl: "https://example.test/api/v2",
		tools: selectors,
		names,
		readOnly: options.readOnly,
		fetch: async (input, init) => {
			requests.push(new Request(input, init));
			return new Response(
				JSON.stringify(
					options.denied
						? {
								code: "INSUFFICIENT_ORG_PERMISSIONS",
								message: "Organization Admin required",
							}
						: {},
				),
				{
					status: options.denied ? 403 : 200,
					headers: { "content-type": "application/json" },
				},
			);
		},
	});
	const server = new McpServer({
		name: "spending-limit-delete",
		version: "1",
	});
	registerNeonTools(server, tools);
	const client = new Client({ name: "spending-limit-delete", version: "1" });
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);
	closeables.push(client, server);
	return {
		client,
		requests,
		tool: tools["organizations.spendingLimit.delete"],
	};
};

describe("hosted spending-limit delete", () => {
	test("registers the approved mutation and supports repeated bodyless DELETE calls", async () => {
		const { client, requests, tool } = await setup();
		const listed = await client.listTools();
		expect(listed.tools.map((entry) => entry.name).sort()).toEqual(
			[
				"get_organization_spending_limit",
				"set_organization_spending_limit",
				"disable_organization_spending_limit",
				"delete_organization_spending_limit",
			].sort(),
		);
		const descriptor = listed.tools.find(
			(entry) => entry.name === "delete_organization_spending_limit",
		);
		expect(descriptor?.annotations).toMatchObject({
			destructiveHint: true,
		});
		expect(descriptor?.annotations?.readOnlyHint ?? false).toBe(false);
		expect(tool.annotations.readOnlyHint).toBe(false);
		expect(descriptor?._meta?.["neon/requiresApproval"]).toBe(true);
		expect(descriptor?.description).toContain("Admin only");
		expect(descriptor?.description).toContain(
			"threshold, notification emails, and suspension",
		);
		expect(descriptor?.description).toContain(
			"use disable_organization_spending_limit",
		);
		expect(tool.requiresApproval).toBe(true);
		expect(tool.metadata).toMatchObject({
			method: "DELETE",
			path: "/organizations/{org_id}/billing/spending_limit",
			readOnlySafe: false,
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			const result = await client.callTool({
				name: "delete_organization_spending_limit",
				arguments: { org_id: "org-1" },
			});
			expect(result.isError).not.toBe(true);
			expect(result.structuredContent).toEqual({ data: null });
		}
		expect(requests.map((request) => request.method)).toEqual([
			"DELETE",
			"DELETE",
		]);
		for (const request of requests) {
			expect(request.url).toBe(
				"https://example.test/api/v2/organizations/org-1/billing/spending_limit",
			);
			expect(request.headers.get("authorization")).toBe(
				"Bearer test-key",
			);
			expect(await request.text()).toBe("");
		}
	});

	test("refuses delete in read-only mode before network access", async () => {
		const { client, requests } = await setup({ readOnly: true });
		const result = await client.callTool({
			name: "delete_organization_spending_limit",
			arguments: { org_id: "org-1" },
		});
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toMatchObject({
			error: {
				message: expect.stringContaining(
					"unavailable in read-only mode",
				),
			},
		});
		expect(requests).toHaveLength(0);
	});

	test("surfaces the API's admin denial without retry or fallback", async () => {
		const { client, requests } = await setup({ denied: true });
		const result = await client.callTool({
			name: "delete_organization_spending_limit",
			arguments: { org_id: "org-1" },
		});
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toMatchObject({
			error: {
				status: 403,
				code: "INSUFFICIENT_ORG_PERMISSIONS",
				message: "Organization Admin required",
				action: "An Organization Admin must perform this action.",
			},
		});
		expect(requests.map((request) => request.method)).toEqual(["DELETE"]);
		expect(await requests[0].text()).toBe("");
	});
});
