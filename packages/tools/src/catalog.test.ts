import { createNeonClient, isNeonError, NeonClientError } from "@neon/sdk";
import { describe, expect, test } from "vitest";
import * as z from "zod";
import {
	createNeonTool,
	createNeonTools,
	customToolIds,
	toolIds,
} from "./index.js";
import { hiddenToolIds } from "./lib/ergonomic/ids.js";
import { toMcpOutputSchema } from "./mcp.js";

const methodPaths = (value: object, prefix = ""): string[] => {
	const paths: string[] = [];
	const proto = Object.getPrototypeOf(value);
	if (proto !== null && proto !== Object.prototype) {
		for (const key of Object.getOwnPropertyNames(proto)) {
			if (key === "constructor") {
				continue;
			}
			if (typeof Reflect.get(value, key) === "function") {
				paths.push(`${prefix}${key}`);
			}
		}
	}
	for (const [key, child] of Object.entries(value)) {
		if (key === "client") {
			continue;
		}
		if (child !== null && typeof child === "object") {
			paths.push(...methodPaths(child, `${prefix}${key}.`));
		}
	}
	return paths.sort();
};

describe("ergonomic catalog coverage", () => {
	test("every public NeonClient method is published or explicitly hidden", () => {
		const neon = createNeonClient({ apiKey: "unused" });
		const publicMethods = methodPaths(neon);
		const custom: readonly string[] = customToolIds;
		const decided = [
			...toolIds.filter((id) => !custom.includes(id)),
			...hiddenToolIds,
		].sort();
		expect(publicMethods).toEqual(decided);
	});

	test("custom tool ids are not NeonClient methods", () => {
		const publicMethods = methodPaths(
			createNeonClient({ apiKey: "unused" }),
		);
		for (const id of customToolIds) {
			expect(publicMethods).not.toContain(id);
		}
	});

	test("hidden selectors are not tools", () => {
		for (const id of hiddenToolIds) {
			expect(toolIds).not.toContain(id);
			expect(() =>
				Reflect.apply(createNeonTool, undefined, [
					id,
					{ apiKey: "test-key" },
				]),
			).toThrow(`Neon tool "${id}" is not published`);
		}
	});
});

describe("incidents.list", () => {
	const operational = {
		result: {
			status_overall: {
				updated: "2026-11-02T22:27:18.595Z",
				status: "Operational",
				status_code: 100,
			},
			status: [],
			incidents: [],
			maintenance: { active: [], upcoming: [] },
		},
	};

	test("reads neonstatus.com without a credential", async () => {
		const requests: Request[] = [];
		const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return new Response(JSON.stringify(operational));
		};
		const tool = createNeonTool("incidents.list", { fetch });
		expect(tool.id).toBe("list_incidents");

		const anonymous = await tool.execute({});
		expect(anonymous.data).toMatchObject({
			status: "operational",
			incidents: [],
		});
		await tool.execute({}, { apiKey: undefined });
		await createNeonTool("incidents.list", {
			apiKey: "napi-secret",
			fetch,
		}).execute({}, { apiKey: "napi-other" });

		expect(requests.map((request) => request.url)).toEqual([
			"https://api.status.io/1.0/status/6878fc85709daa75be6c7e3c",
			"https://api.status.io/1.0/status/6878fc85709daa75be6c7e3c",
			"https://api.status.io/1.0/status/6878fc85709daa75be6c7e3c",
		]);
		for (const request of requests) {
			expect(request.headers.has("authorization")).toBe(false);
		}
	});

	test("says updated_at is when the overall status was last updated, not when the page was fetched", () => {
		const tool = createNeonTool("incidents.list", {});
		expect(tool.description).toContain(
			"updated_at is when neonstatus.com last updated the overall status",
		);
		const schema = z.toJSONSchema(tool.outputSchema);
		expect(schema.properties?.updated_at).toMatchObject({
			description: expect.stringContaining(
				"not when this call fetched it",
			),
		});
	});

	test("rejects unknown input before fetching", async () => {
		let called = false;
		const tool = createNeonTool("incidents.list", {
			fetch: async () => {
				called = true;
				return new Response(JSON.stringify(operational));
			},
		});
		await expect(
			Reflect.apply(tool.execute, tool, [{ region: "aws-us-east-2" }]),
		).rejects.toThrow();
		expect(called).toBe(false);
	});
});

describe("special mappings", () => {
	const jsonResponse = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	test("maps transfer fields onto the SDK input", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["projects.transfer"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({});
			},
		});

		await tools["projects.transfer"].execute({
			source_org_id: "org-from",
			destination_org_id: "org-to",
			project_ids: ["project-id"],
		});

		expect(requests[0].url).toContain(
			"/organizations/org-from/projects/transfer",
		);
		expect(await requests[0].json()).toEqual({
			destination_org_id: "org-to",
			project_ids: ["project-id"],
		});
	});

	test.each([
		"consumption.perProjectV2",
		"consumption.perBranchV2",
	] as const)("%s sends group_by", async (id) => {
		const requests: Request[] = [];
		const tool = createNeonTool(id, {
			apiKey: "test-key",
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ projects: [], branches: [] });
			},
		});

		await tool.execute({
			org_id: "org-id",
			project_ids: ["project-id"],
			from: "2026-01-01T00:00:00Z",
			to: "2026-01-02T00:00:00Z",
			granularity: "daily",
			metrics: ["ai_gateway_total_tokens"],
			group_by: "model",
		});

		expect(new URL(requests[0].url).searchParams.get("group_by")).toBe(
			"model",
		);
	});

	describe("postgres.dataApi.get", () => {
		const input = {
			project_id: "project-id",
			branch_id: "br-main",
			database_name: "neondb",
		};
		const dataApiTool = (response: () => Response) => {
			const tool = createNeonTool("postgres.dataApi.get", {
				apiKey: "test-key",
				fetch: async () => response(),
			});
			const validateOutput = (data: unknown) =>
				toMcpOutputSchema(tool.outputSchema)["~standard"].validate({
					data,
				});
			return { tool, validateOutput };
		};

		test("returns enabled false when the database has no Data API", async () => {
			const { tool, validateOutput } = dataApiTool(() =>
				jsonResponse({ code: "", message: "data api not found" }, 404),
			);

			const result = await tool.execute(input);

			expect(result).toEqual({ data: { enabled: false } });
			expect(validateOutput(result.data)).not.toHaveProperty("issues");
		});

		test("adds enabled true to a configured Data API", async () => {
			const { tool, validateOutput } = dataApiTool(() =>
				jsonResponse({
					url: "https://ep-host.apirest.neon.tech/neondb/rest/v1",
					status: "ready",
					settings: { db_schemas: ["public"] },
				}),
			);

			const result = await tool.execute(input);

			expect(result).toEqual({
				data: {
					url: "https://ep-host.apirest.neon.tech/neondb/rest/v1",
					status: "ready",
					settings: { db_schemas: ["public"] },
					enabled: true,
				},
			});
			expect(validateOutput(result.data)).not.toHaveProperty("issues");
		});

		test.each([
			"database not found",
			"branch not found",
		])("still throws the 404 for %s", async (message) => {
			const { tool } = dataApiTool(() =>
				jsonResponse({ code: "", message }, 404),
			);

			await expect(tool.execute(input)).rejects.toMatchObject({
				status: 404,
				message,
			});
		});
	});

	test("queries Loki on the telemetry API and returns its body unchanged", async () => {
		const body = {
			status: "success",
			data: {
				resultType: "streams",
				encodingFlags: ["categorize-labels"],
				result: [
					{
						stream: { entity_type: "function" },
						values: [
							["1793988960709494000", "invoke end"],
							["1793988960709494000", "empty", {}],
							[
								"1793988960709494000",
								"rich",
								{
									structuredMetadata: {
										attributes: '{"retry":true}',
									},
								},
							],
						],
					},
				],
			},
			warnings: ["result truncated"],
		};
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["logs.loki.queryRange"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse(body);
			},
		});
		const tool = tools["logs.loki.queryRange"];

		expect(tool.id).toBe("query_range_logs_loki");
		expect(tool.annotations.readOnlyHint).toBe(true);
		expect(tool.description).toContain("don't echo them unasked");
		expect(
			tool.inputSchema.safeParse({
				project_id: "p-1",
				branch_id: "br-1",
				query: "{}",
				field: "x",
			}).success,
		).toBe(false);
		const result = await tool.execute({
			project_id: "p-1",
			branch_id: "br-1",
			query: '{entity_type="function"}',
			since: "30m",
			limit: 10,
		});

		expect(result).toEqual({ data: body });
		expect(tool.outputSchema.safeParse(body).success).toBe(true);
		expect(
			tool.outputSchema.safeParse({
				...body,
				data: {
					...body.data,
					result: [
						{ stream: {}, values: [[{}, "bad", {}, "extra"]] },
					],
				},
			}).success,
		).toBe(false);
		expect(requests[0].headers.get("x-loki-response-encoding-flags")).toBe(
			"categorize-labels",
		);
		const url = new URL(requests[0].url);
		expect(url.pathname).toBe(
			"/telemetry/v1/projects/p-1/branches/br-1/loki/api/v1/query_range",
		);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			query: '{entity_type="function"}',
			since: "30m",
			limit: "10",
		});
	});

	test("default log discovery executes the three native tools on a custom origin", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			baseUrl: "https://custom.example/api/v2",
			tools: toolIds,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				return jsonResponse(
					request.url.includes("query_range")
						? {
								status: "success",
								data: { resultType: "streams", result: [] },
							}
						: { status: "success", data: ["service_name"] },
				);
			},
		});
		expect(toolIds).not.toContain("logs.query");
		expect(toolIds).not.toContain("logs.fields");
		expect(toolIds).not.toContain("logs.fieldValues");
		await tools["logs.loki.queryRange"].execute({
			project_id: "p",
			branch_id: "b",
			query: "{}",
		});
		await tools["logs.loki.labels"].execute({
			project_id: "p",
			branch_id: "b",
		});
		await tools["logs.loki.labelValues"].execute({
			project_id: "p",
			branch_id: "b",
			name: "service_name",
		});
		expect(
			requests.map(
				(request) =>
					new URL(request.url).origin + new URL(request.url).pathname,
			),
		).toEqual([
			"https://custom.example/telemetry/v1/projects/p/branches/b/loki/api/v1/query_range",
			"https://custom.example/telemetry/v1/projects/p/branches/b/loki/api/v1/labels",
			"https://custom.example/telemetry/v1/projects/p/branches/b/loki/api/v1/label/service_name/values",
		]);
		expect(requests[0].headers.get("x-loki-response-encoding-flags")).toBe(
			"categorize-labels",
		);
	});

	test("preserves and validates native log-volume matrix results", async () => {
		const body = {
			status: "success",
			data: {
				resultType: "matrix",
				result: [
					{
						metric: { service_name: "postgres" },
						values: [[1700000000, "42"]],
					},
				],
			},
		};
		const requests: Request[] = [];
		const tool = createNeonTools({
			apiKey: "test-key",
			tools: ["logs.loki.queryRange"],
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse(body);
			},
		})["logs.loki.queryRange"];
		const result = await tool.execute({
			project_id: "p",
			branch_id: "b",
			query: 'sum by (service_name) (count_over_time({service_name="postgres"}[1m]))',
			step: "30s",
		});
		expect(result.data).toEqual(body);
		expect(new URL(requests[0].url).searchParams.get("step")).toBe("30s");
		expect(tool.outputSchema.safeParse(body).success).toBe(true);
		expect(
			tool.outputSchema.safeParse({
				...body,
				data: {
					...body.data,
					result: [{ metric: {}, values: [["bad", 3, 4]] }],
				},
			}).success,
		).toBe(false);
	});

	test("native log tool inputs reject invalid project and branch IDs", () => {
		const tools = createNeonTools({
			apiKey: "test",
			tools: [
				"logs.loki.queryRange",
				"logs.loki.labels",
				"logs.loki.labelValues",
			],
		});
		expect(
			tools["logs.loki.queryRange"].inputSchema.safeParse({
				project_id: "bad project",
				branch_id: "b",
				query: "{}",
			}).success,
		).toBe(false);
		expect(
			tools["logs.loki.labels"].inputSchema.safeParse({
				project_id: "p",
				branch_id: "",
			}).success,
		).toBe(false);
		expect(
			tools["logs.loki.labelValues"].inputSchema.safeParse({
				project_id: "p",
				branch_id: "",
				name: "service_name",
			}).success,
		).toBe(false);
	});

	test("rejects an empty log label name before making a request", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test",
			tools: ["logs.loki.labelValues"],
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ status: "success", data: [] });
			},
		});
		await expect(
			tools["logs.loki.labelValues"].execute({
				project_id: "p",
				branch_id: "b",
				name: "",
			}),
		).rejects.toThrow();
		expect(requests).toEqual([]);
	});

	test("maps snapshot restore finalize rather than finalize_restore", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["snapshots.restore"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ branch: { id: "br-id" } });
			},
		});

		await tools["snapshots.restore"].execute({
			project_id: "project-id",
			snapshot_id: "snapshot-id",
			name: "restored",
			target_branch_id: "br-target",
			finalize: false,
		});

		expect(
			tools["snapshots.restore"].inputSchema.safeParse({
				project_id: "project-id",
				snapshot_id: "snapshot-id",
				finalize_restore: true,
			}).success,
		).toBe(false);
		expect(await requests[0].json()).toEqual({
			name: "restored",
			target_branch_id: "br-target",
			finalize_restore: false,
		});
	});

	test("maps expires_at to expiresAt on snapshot create", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["snapshots.create"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ snapshot: { id: "snap-id" } });
			},
		});

		await tools["snapshots.create"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			expires_at: "2026-09-01T00:00:00Z",
		});

		expect(requests[0].url).toContain(
			"expires_at=2026-09-01T00%3A00%3A00Z",
		);
	});

	test("maps auth.disable delete_data", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["auth.disable"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return new Response(null, { status: 204 });
			},
		});

		await tools["auth.disable"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			delete_data: true,
		});

		expect(await requests[0].json()).toEqual({ delete_data: true });
	});

	test("maps the OAuth server and OAuth client tools onto the SDK", async () => {
		const listedClients = [
			{
				client_id: "listed-a",
				name: "App A",
				type: "confidential",
				redirect_uris: ["https://a.example.com/cb"],
				resources: ["https://res-a.example.com"],
				skip_consent: false,
				disabled: false,
				created_at: "2026-01-02T03:04:05.000Z",
			},
			{
				client_id: "listed-b",
				name: "App B",
				type: "public",
				redirect_uris: ["https://b.example.com/cb"],
				resources: [],
				skip_consent: true,
				disabled: true,
			},
		];
		const serverConfig = {
			enabled: false,
			login_page: "https://login.example.com",
		};
		const updatedServerConfig = {
			enabled: true,
			login_page: "https://login.example.com",
			mcp: { resource: "https://mcp.example.com" },
		};
		const fetchedClient = { client_id: "fetched-id", name: "Fetched" };
		const updatedClient = { client_id: "updated-id", name: "renamed" };
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: [
				"auth.oauthServer.get",
				"auth.oauthServer.update",
				"auth.oauthClients.list",
				"auth.oauthClients.get",
				"auth.oauthClients.create",
				"auth.oauthClients.update",
				"auth.oauthClients.delete",
				"auth.oauthClients.rotateSecret",
			] as const,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				if (request.method === "DELETE") {
					return new Response(null, { status: 204 });
				}
				if (
					request.url.endsWith("/clients") &&
					request.method === "GET"
				) {
					return jsonResponse({ clients: listedClients });
				}
				if (request.url.endsWith("/rotate_secret")) {
					return jsonResponse({ client_secret: "cs_rotated_2b7c" });
				}
				if (request.method === "POST") {
					return jsonResponse({
						client_id: "created-id",
						client_secret: "cs_created_8f3a",
					});
				}
				if (request.url.endsWith("/plugins/oauth-provider")) {
					return jsonResponse(
						request.method === "PATCH"
							? updatedServerConfig
							: serverConfig,
					);
				}
				return jsonResponse(
					request.method === "PATCH" ? updatedClient : fetchedClient,
				);
			},
		});
		const ids = { project_id: "project-id", branch_id: "branch-id" };
		const client = { ...ids, client_id: "clientid" };

		const serverGot = await tools["auth.oauthServer.get"].execute(ids);
		const serverUpdated = await tools["auth.oauthServer.update"].execute({
			...ids,
			enabled: true,
			login_page: "https://login.example.com",
			consent_page: "https://consent.example.com",
			mcp: { resource: "https://mcp.example.com" },
			resources: [{ identifier: "https://res-server.example.com" }],
		});
		const listed = await tools["auth.oauthClients.list"].execute(ids);
		const clientGot = await tools["auth.oauthClients.get"].execute(client);
		const created = await tools["auth.oauthClients.create"].execute({
			...ids,
			name: "app",
			redirect_uris: ["https://app.example.com/cb"],
			type: "confidential",
			resources: ["https://create-res.example.com"],
			skip_consent: true,
		});
		const clientUpdated = await tools["auth.oauthClients.update"].execute({
			...client,
			name: "renamed",
			redirect_uris: ["https://renamed.example.com/cb"],
			skip_consent: false,
			disabled: true,
			resources: ["https://update-res.example.com"],
		});
		const rotated =
			await tools["auth.oauthClients.rotateSecret"].execute(client);
		await tools["auth.oauthClients.delete"].execute(client);

		const base = "/projects/project-id/branches/branch-id/auth";
		expect(
			requests.map(
				(r) =>
					`${r.method} ${new URL(r.url).pathname.replace("/api/v2", "")}`,
			),
		).toEqual([
			`GET ${base}/plugins/oauth-provider`,
			`PATCH ${base}/plugins/oauth-provider`,
			`GET ${base}/oauth-provider/clients`,
			`GET ${base}/oauth-provider/clients/clientid`,
			`POST ${base}/oauth-provider/clients`,
			`PATCH ${base}/oauth-provider/clients/clientid`,
			`POST ${base}/oauth-provider/clients/clientid/rotate_secret`,
			`DELETE ${base}/oauth-provider/clients/clientid`,
		]);
		expect(await requests[1].json()).toEqual({
			enabled: true,
			login_page: "https://login.example.com",
			consent_page: "https://consent.example.com",
			mcp: { resource: "https://mcp.example.com" },
			resources: [{ identifier: "https://res-server.example.com" }],
		});
		expect(await requests[4].json()).toEqual({
			name: "app",
			redirect_uris: ["https://app.example.com/cb"],
			type: "confidential",
			resources: ["https://create-res.example.com"],
			skip_consent: true,
		});
		expect(await requests[5].json()).toEqual({
			name: "renamed",
			redirect_uris: ["https://renamed.example.com/cb"],
			skip_consent: false,
			disabled: true,
			resources: ["https://update-res.example.com"],
		});
		expect(serverGot).toEqual({ data: serverConfig });
		expect(serverUpdated).toEqual({ data: updatedServerConfig });
		expect(clientGot).toEqual({ data: fetchedClient });
		expect(clientUpdated).toEqual({ data: updatedClient });
		expect(listed).toEqual({ data: listedClients });
		expect(created).toEqual({
			data: { client_id: "created-id", client_secret: "cs_created_8f3a" },
		});
		expect(rotated).toEqual({ data: { client_secret: "cs_rotated_2b7c" } });
		for (const id of [
			"auth.oauthServer.update",
			"auth.oauthClients.create",
			"auth.oauthClients.update",
			"auth.oauthClients.delete",
			"auth.oauthClients.rotateSecret",
		] as const) {
			expect(tools[id].requiresApproval).toBe(true);
			expect(tools[id].annotations.readOnlyHint).toBe(false);
		}
		for (const id of [
			"auth.oauthClients.delete",
			"auth.oauthClients.rotateSecret",
		] as const) {
			expect(tools[id].annotations.destructiveHint).toBe(true);
		}
		for (const id of [
			"auth.oauthServer.get",
			"auth.oauthClients.list",
			"auth.oauthClients.get",
		] as const) {
			expect(tools[id].requiresApproval).toBe(false);
			expect(tools[id].annotations.readOnlyHint).toBe(true);
		}
	});

	test("maps the Neon Auth branch settings tools onto the SDK and returns the secrets the API returns", async () => {
		const smtp = {
			type: "standard",
			host: "smtp.example.com",
			port: 587,
			username: "mailer",
			password: "*****123",
			sender_email: "auth@example.com",
			sender_name: "Example",
		};
		const plugins = {
			magic_link: {
				enabled: false,
				expires_in: 5,
				disable_sign_up: false,
			},
			email_provider: smtp,
			oauth_providers: [
				{ id: "google", type: "shared" },
				{
					id: "github",
					type: "standard",
					client_id: "gh-client",
					client_secret: "*****456",
				},
			],
			allow_localhost: true,
		};
		const webhook = {
			enabled: true,
			webhook_url: "https://hooks.example.com/auth",
			enabled_events: ["user.created"],
			timeout_seconds: 5,
		};
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: [
				"auth.allowLocalhost.get",
				"auth.allowLocalhost.update",
				"auth.emailAndPassword.get",
				"auth.emailAndPassword.update",
				"auth.emailProvider.get",
				"auth.emailProvider.update",
				"auth.emailProvider.sendTest",
				"auth.plugins.get",
				"auth.plugins.magicLink.update",
				"auth.plugins.organization.update",
				"auth.plugins.phoneNumber.get",
				"auth.plugins.phoneNumber.update",
				"auth.webhooks.get",
				"auth.webhooks.update",
				"auth.logsExport.update",
			] as const,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				const path = new URL(request.url).pathname;
				if (path.endsWith("/email_provider/test")) {
					return jsonResponse({
						success: false,
						error_message: "nope",
					});
				}
				if (path.endsWith("/email_provider")) {
					return jsonResponse(smtp);
				}
				if (path.endsWith("/plugins")) {
					return jsonResponse(plugins);
				}
				if (path.endsWith("/webhooks")) {
					return jsonResponse(webhook);
				}
				return jsonResponse({ path });
			},
		});
		const ids = { project_id: "project-id", branch_id: "branch-id" };

		await tools["auth.allowLocalhost.get"].execute(ids);
		await tools["auth.allowLocalhost.update"].execute({
			...ids,
			allow_localhost: false,
		});
		await tools["auth.emailAndPassword.get"].execute(ids);
		await tools["auth.emailAndPassword.update"].execute({
			...ids,
			disable_sign_up: true,
			revoke_sessions_on_password_reset: true,
		});
		const providerGot = await tools["auth.emailProvider.get"].execute(ids);
		const providerUpdated = await tools[
			"auth.emailProvider.update"
		].execute({
			...ids,
			body: {
				type: "standard",
				host: "smtp.example.com",
				password: "new-password",
			},
		});
		const sent = await tools["auth.emailProvider.sendTest"].execute({
			...ids,
			recipient_email: "dev@example.com",
		});
		const pluginsGot = await tools["auth.plugins.get"].execute(ids);
		await tools["auth.plugins.magicLink.update"].execute({
			...ids,
			enabled: true,
			expires_in: 10,
		});
		await tools["auth.plugins.organization.update"].execute({
			...ids,
			membership_limit: 50,
			creator_role: "admin",
		});
		await tools["auth.plugins.phoneNumber.get"].execute(ids);
		await tools["auth.plugins.phoneNumber.update"].execute({
			...ids,
			otp_expires_in: 120,
		});
		const webhookGot = await tools["auth.webhooks.get"].execute(ids);
		await tools["auth.webhooks.update"].execute({
			...ids,
			enabled: false,
		});
		await tools["auth.logsExport.update"].execute({
			...ids,
			enabled: false,
		});

		const base = "/projects/project-id/branches/branch-id/auth";
		expect(
			requests.map(
				(r) =>
					`${r.method} ${new URL(r.url).pathname.replace("/api/v2", "")}`,
			),
		).toEqual([
			`GET ${base}/allow_localhost`,
			`PATCH ${base}/allow_localhost`,
			`GET ${base}/email_and_password`,
			`PATCH ${base}/email_and_password`,
			`GET ${base}/email_provider`,
			`PATCH ${base}/email_provider`,
			`POST ${base}/email_provider/test`,
			`GET ${base}/plugins`,
			`PATCH ${base}/plugins/magic-link`,
			`PATCH ${base}/plugins/organization`,
			`GET ${base}/plugins/phone-number`,
			`PATCH ${base}/plugins/phone-number`,
			`GET ${base}/webhooks`,
			`PUT ${base}/webhooks`,
			`PATCH ${base}/logs_export`,
		]);
		expect(
			await Promise.all(
				requests.filter((r) => r.method !== "GET").map((r) => r.json()),
			),
		).toEqual([
			{ allow_localhost: false },
			{ disable_sign_up: true, revoke_sessions_on_password_reset: true },
			{
				type: "standard",
				host: "smtp.example.com",
				password: "new-password",
			},
			{ recipient_email: "dev@example.com" },
			{ enabled: true, expires_in: 10 },
			{ membership_limit: 50, creator_role: "admin" },
			{ otp_expires_in: 120 },
			{ enabled: false },
			{ enabled: false },
		]);

		expect(providerGot).toEqual({ data: smtp });
		expect(providerUpdated).toEqual({ data: smtp });
		expect(pluginsGot).toEqual({ data: plugins });

		expect(sent).toEqual({
			data: { success: false, error_message: "nope" },
		});
		expect(webhookGot).toEqual({ data: webhook });

		for (const id of [
			"auth.allowLocalhost.update",
			"auth.emailAndPassword.update",
			"auth.emailProvider.update",
			"auth.emailProvider.sendTest",
			"auth.plugins.magicLink.update",
			"auth.plugins.organization.update",
			"auth.plugins.phoneNumber.update",
			"auth.webhooks.update",
			"auth.logsExport.update",
		] as const) {
			expect(tools[id].requiresApproval).toBe(true);
			expect(tools[id].annotations.readOnlyHint).toBe(false);
		}
		expect(
			tools["auth.emailProvider.sendTest"].annotations.openWorldHint,
		).toBe(true);
		for (const id of [
			"auth.allowLocalhost.get",
			"auth.emailAndPassword.get",
			"auth.plugins.phoneNumber.get",
			"auth.webhooks.get",
		] as const) {
			expect(tools[id].requiresApproval).toBe(false);
			expect(tools[id].annotations.readOnlyHint).toBe(true);
		}
		for (const id of [
			"auth.emailProvider.get",
			"auth.plugins.get",
		] as const) {
			expect(tools[id].requiresApproval).toBe(true);
			expect(tools[id].annotations.readOnlyHint).toBe(true);
			expect(tools[id].metadata.readOnlySafe).toBe(true);
		}
	});

	test("auth.emailProvider tools leave a shared provider untouched", async () => {
		const shared = {
			type: "shared",
			sender_email: "auth@mail.example.com",
			sender_name: "Neon Auth",
		};
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["auth.emailProvider.get"] as const,
			fetch: async () => jsonResponse(shared),
		});
		expect(
			await tools["auth.emailProvider.get"].execute({
				project_id: "project-id",
				branch_id: "branch-id",
			}),
		).toEqual({ data: shared });
	});

	test("maps apiKeys.create key_name", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["apiKeys.create"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ id: 1, key: "napi-secret" });
			},
		});

		await tools["apiKeys.create"].execute({ key_name: "agent" });

		expect(await requests[0].json()).toEqual({ key_name: "agent" });
	});

	test("organization writes require approval and reads do not", () => {
		const tools = createNeonTools({ apiKey: "test-key", tools: toolIds });
		for (const id of [
			"organizations.members.update",
			"organizations.members.remove",
			"organizations.invitations.create",
			"organizations.spendingLimit.set",
			"organizations.spendingLimit.delete",
			"organizations.spendingLimit.disable",
			"organizations.apiKeys.create",
			"organizations.apiKeys.revoke",
		] as const) {
			expect(tools[id].requiresApproval, id).toBe(true);
			expect(tools[id].annotations.destructiveHint, id).toBe(true);
		}
		for (const id of [
			"organizations.get",
			"organizations.members.list",
			"organizations.members.get",
			"organizations.invitations.list",
			"organizations.spendingLimit.get",
			"organizations.apiKeys.list",
		] as const) {
			expect(tools[id].requiresApproval, id).toBe(false);
			expect(tools[id].annotations.readOnlyHint, id).toBe(true);
		}
	});

	test("maps organization inputs onto the SDK", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: [
				"organizations.spendingLimit.set",
				"organizations.apiKeys.create",
				"organizations.members.list",
			] as const,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				if (request.url.endsWith("/billing/spending_limit"))
					return jsonResponse({ spending_limit_cents: 5000 });
				if (request.url.includes("/members")) {
					return jsonResponse({
						members: [
							{ member: { id: "m-1" } },
							{ member: { id: "m-2" } },
						],
						pagination: { next: "c1" },
					});
				}
				return jsonResponse({ id: 1, key: "napi-secret" });
			},
		});

		await tools["organizations.spendingLimit.set"].execute({
			org_id: "org-1",
			spending_limit_cents: 5000,
		});
		await tools["organizations.apiKeys.create"].execute({
			org_id: "org-1",
			key_name: "agent",
			project_id: "p-1",
		});
		const members = await tools["organizations.members.list"].execute({
			org_id: "org-1",
			limit: 1,
		});

		expect(new URL(requests[0].url).pathname).toBe(
			"/api/v2/organizations/org-1/billing/spending_limit",
		);
		expect(await requests[0].json()).toEqual({
			spending_limit_cents: 5000,
		});
		expect(await requests[1].json()).toEqual({
			key_name: "agent",
			project_id: "p-1",
		});
		expect(requests).toHaveLength(3);
		expect(members.data).toEqual([{ member: { id: "m-1" } }]);
	});

	test("keeps the database selector distinct from its new name", async () => {
		const requests: Request[] = [];
		const tool = createNeonTool("postgres.databases.update", {
			apiKey: "test-key",
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ database: { name: "renamed" } });
			},
		});

		await tool.execute({
			project_id: "project-id",
			branch_id: "branch-id",
			database_name: "original",
			name: "renamed",
		});

		expect(requests).toHaveLength(1);
		expect(new URL(requests[0].url).pathname).toBe(
			"/api/v2/projects/project-id/branches/branch-id/databases/original",
		);
		expect(await requests[0].json()).toEqual({
			database: { name: "renamed" },
		});
	});

	test("maps member confirmation flags into SDK input", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["projects.members.setRole"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ role: "viewer" });
			},
		});

		await tools["projects.members.setRole"].execute({
			project_id: "project-id",
			member_id: "00000000-0000-0000-0000-000000000000",
			role: "viewer",
			confirm_self_demotion: true,
		});

		expect(requests[0].url).toContain("confirm_self_demotion=true");
		expect(await requests[0].json()).toEqual({ role: "viewer" });
	});

	test("walks object list pages and throws when truncated without a cursor", async () => {
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["storage.objects.list"] as const,
			fetch: async () =>
				jsonResponse({
					folders: [],
					objects: [],
					prefix: "",
					is_truncated: true,
				}),
		});

		let thrown: unknown;
		try {
			await tools["storage.objects.list"].execute({
				project_id: "project-id",
				branch_id: "branch-id",
				bucket_name: "assets",
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(NeonClientError);
		expect(isNeonError(thrown)).toBe(true);
		if (thrown instanceof NeonClientError) {
			expect(thrown.kind).toBe("client");
			expect(thrown.message).toContain("truncated without a next cursor");
		}
	});

	test("forwards region_id on endpoint create", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["postgres.endpoints.create"] as const,
			fetch: async (input, init) => {
				requests.push(
					input instanceof Request ? input : new Request(input, init),
				);
				return jsonResponse({
					endpoint: { id: "ep-id", type: "read_write" },
				});
			},
		});

		await tools["postgres.endpoints.create"].execute({
			project_id: "project-id",
			branch_id: "br-id",
			type: "read_write",
			region_id: "aws-us-west-2",
		});

		expect(await requests[0].json()).toEqual({
			endpoint: {
				branch_id: "br-id",
				type: "read_write",
				region_id: "aws-us-west-2",
			},
		});
	});

	test("regions.list takes no org_id", () => {
		const tool = createNeonTool("regions.list", { apiKey: "test-key" });
		expect(tool.inputSchema.safeParse({ org_id: "org-1" }).success).toBe(
			false,
		);
		expect(tool.inputSchema.safeParse({}).success).toBe(true);
	});

	test("resetFromParent is destructive; compareSchema is read-only", () => {
		const reset = createNeonTool("branches.resetFromParent", {
			apiKey: "test-key",
		});
		expect(reset.annotations.destructiveHint).toBe(true);
		expect(reset.requiresApproval).toBe(true);
		expect(reset.description).toContain(
			"discarding the branch's own changes. NEVER run autonomously: run it only when the user's own message asks for it and unambiguously identifies its target; otherwise ask first.",
		);
		const preserve = z.toJSONSchema(reset.inputSchema).properties
			?.preserve_under_name;
		expect(JSON.stringify(preserve)).toContain(
			"Required when the branch has children",
		);
		expect(JSON.stringify(preserve)).not.toContain("source_branch_id");

		const compare = createNeonTool("branches.compareSchema", {
			apiKey: "test-key",
		});
		expect(compare.annotations.readOnlyHint).toBe(true);
		expect(compare.requiresApproval).toBe(false);
	});

	test("maps resetFromParent and compareSchema field names", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: [
				"branches.resetFromParent",
				"branches.compareSchema",
			] as const,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				if (request.url.includes("/restore")) {
					return jsonResponse({
						branch: { id: "br-child" },
						operations: [],
					});
				}
				if (request.url.includes("/compare_schema")) {
					return jsonResponse({ diff: "" });
				}
				return jsonResponse({
					branch: { id: "br-child", parent_id: "br-parent" },
				});
			},
		});

		await tools["branches.resetFromParent"].execute({
			project_id: "project-id",
			branch_id: "br-child",
			preserve_under_name: "old",
		});
		const restore = requests.find((request) =>
			request.url.includes("/restore"),
		);
		expect(restore).toBeDefined();
		expect(await restore?.json()).toEqual({
			source_branch_id: "br-parent",
			preserve_under_name: "old",
		});

		requests.length = 0;
		await tools["branches.compareSchema"].execute({
			project_id: "project-id",
			branch_id: "br-child",
			database_name: "neondb",
			base_branch_id: "br-parent",
		});
		expect(requests[0].url).toContain("db_name=neondb");
		expect(requests[0].url).toContain("base_branch_id=br-parent");
		expect(
			tools["branches.compareSchema"].inputSchema.safeParse({
				project_id: "project-id",
				branch_id: "br-child",
				db_name: "neondb",
			}).success,
		).toBe(false);
	});

	test("forwards trigger create body without flattening the discriminator", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["triggers.create"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse(
					{
						trigger: {
							type: "schedule",
							trigger_id: "trg-1",
							function_slug: "worker",
							name: "daily-refresh",
							function_path: "/",
							schedule: { cron: "0 9 * * *" },
							enabled: false,
							version: 1,
							next_run_at: null,
							source_branch_id: "br-id",
							inherited: false,
						},
					},
					201,
				);
			},
		});

		const body = {
			type: "schedule" as const,
			function_slug: "worker",
			name: "daily-refresh",
			schedule: { cron: "0 9 * * *" },
		};
		await tools["triggers.create"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			body,
		});

		expect(requests[0].method).toBe("POST");
		expect(requests[0].url).toContain(
			"/projects/project-id/branches/branch-id/triggers",
		);
		expect(await requests[0].json()).toEqual(body);
	});

	test("forwards storage_object_created trigger create body", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["triggers.create"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse(
					{
						trigger: {
							type: "storage_object_created",
							trigger_id: "trg-2",
							function_slug: "ingest",
							name: "uploads",
							function_path: "/",
							storage_object_created: {
								bucket_name: "uploads",
								prefix: "incoming/",
							},
							enabled: true,
							version: 1,
							inherited: false,
						},
					},
					201,
				);
			},
		});

		const body = {
			type: "storage_object_created" as const,
			function_slug: "ingest",
			name: "uploads",
			storage_object_created: {
				bucket_name: "uploads",
				prefix: "incoming/",
			},
		};
		await tools["triggers.create"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			body,
		});

		expect(requests[0].method).toBe("POST");
		expect(await requests[0].json()).toEqual(body);
	});

	test("trigger list is a single request, not a paginated walk", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["triggers.list"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ triggers: [] });
			},
		});

		const listed = await tools["triggers.list"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
		});

		expect(requests).toHaveLength(1);
		expect(requests[0].url).not.toContain("cursor=");
		expect(listed.data).toEqual([]);
		const schema = z.toJSONSchema(tools["triggers.list"].inputSchema);
		expect(schema.properties).not.toHaveProperty("cursor");
		expect(tools["triggers.list"].description).not.toContain(
			"Returns every page",
		);
	});

	test("credentials.create sends expires_at in the body", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["credentials.create"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({
					token_id: "nak_live_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					token_id_short: "aaaaaaaaaaaa",
					api_token: "nt_live_new",
					s3_secret_access_key: "nsk_live_new",
					scopes: ["storage:read"],
					branch_id: "branch-id",
					created_at: "2026-09-10T00:00:00Z",
					expires_at: "2026-09-11T00:00:00Z",
				});
			},
		});

		const result = await tools["credentials.create"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			scopes: ["storage:read"],
			principal_type: "user",
			expires_at: "2026-09-11T00:00:00Z",
		});

		expect(result.data).toMatchObject({
			expires_at: "2026-09-11T00:00:00Z",
		});
		expect(requests[0].method).toBe("POST");
		expect(requests[0].url).toContain(
			"/projects/project-id/branches/branch-id/credentials",
		);
		expect(await requests[0].json()).toEqual({
			scopes: ["storage:read"],
			principal_type: "user",
			expires_at: "2026-09-11T00:00:00Z",
		});
	});

	test("rotate maps path ids and is marked non-idempotent", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["credentials.rotate"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({
					token_id: "nak_live_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					token_id_short: "aaaaaaaaaaaa",
					api_token: "nt_live_new",
					s3_secret_access_key: "nsk_live_new",
					scopes: ["storage:read"],
					branch_id: "branch-id",
					principal_type: "user",
					created_at: "2026-09-10T00:00:00Z",
				});
			},
		});

		expect(tools["credentials.rotate"].annotations.idempotentHint).toBe(
			false,
		);
		expect(tools["credentials.rotate"].requiresApproval).toBe(true);

		await tools["credentials.rotate"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			token_id: "nak_live_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		});

		expect(requests[0].method).toBe("POST");
		expect(requests[0].url).toContain(
			"/projects/project-id/branches/branch-id/credentials/nak_live_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/rotate",
		);
	});

	test("realtime.enable sends allowed_origins as the body and waits for pending to clear", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["realtime.enable"] as const,
			wait: { pollIntervalMs: 1 },
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				if (request.method !== "GET") {
					return new Response(null, { status: 202 });
				}
				return jsonResponse({
					enabled: true,
					pending: requests.length < 3,
				});
			},
		});

		expect(tools["realtime.enable"].requiresApproval).toBe(true);
		await tools["realtime.enable"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
			allowed_origins: ["https://app.example.com"],
		});

		expect(requests[0].method).toBe("POST");
		expect(requests[0].url).toMatch(
			/\/projects\/project-id\/branches\/branch-id\/realtime$/,
		);
		expect(await requests[0].json()).toEqual({
			allowed_origins: ["https://app.example.com"],
		});
		expect(requests.map((r) => r.method)).toEqual(["POST", "GET", "GET"]);
	});

	test("realtime.secret requires approval and returns the branch secret", async () => {
		const requests: Request[] = [];
		const tools = createNeonTools({
			apiKey: "test-key",
			tools: ["realtime.secret"] as const,
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse({ secret: "rt_secret", pending: false });
			},
		});

		expect(tools["realtime.secret"].requiresApproval).toBe(true);
		expect(tools["realtime.secret"].annotations.readOnlyHint).toBe(true);
		const result = await tools["realtime.secret"].execute({
			project_id: "project-id",
			branch_id: "branch-id",
		});

		expect(result).toEqual({
			data: { secret: "rt_secret", pending: false },
		});
		expect(requests[0].method).toBe("GET");
		expect(requests[0].url).toMatch(
			/\/projects\/project-id\/branches\/branch-id\/realtime\/secret$/,
		);
	});

	test("postgres.roles.create takes access and rejects scope fields on admin", () => {
		const tool = createNeonTool("postgres.roles.create", {
			apiKey: "test-key",
		});
		expect(tool.id).toBe("create_postgres_roles");
		expect(tool.description).toContain("neon_superuser");
		const schema = z.toJSONSchema(tool.inputSchema);
		expect(Object.keys(schema.properties ?? {})).toEqual([
			"project_id",
			"branch_id",
			"name",
			"no_login",
			"access",
			"database_name",
			"schemas",
		]);
		const base = { project_id: "p", branch_id: "br", name: "app" };
		expect(
			tool.inputSchema.safeParse({ ...base, access: "read_only" })
				.success,
		).toBe(true);
		for (const input of [
			{ ...base, database_name: "neondb" },
			{ ...base, access: "admin", schemas: ["public"] },
			{ ...base, access: "read_only", schemas: [] },
			{ ...base, access: "readonly" },
		]) {
			expect(
				tool.inputSchema.safeParse(input).success,
				JSON.stringify(input),
			).toBe(false);
		}
	});

	test("postgres.roles.create without access sends the same body as before", async () => {
		const requests: Request[] = [];
		const tool = createNeonTool("postgres.roles.create", {
			apiKey: "test-key",
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return jsonResponse(
					{ role: { name: "app" }, operations: [] },
					201,
				);
			},
		});
		await tool.execute({ project_id: "p", branch_id: "br", name: "app" });
		expect(requests).toHaveLength(1);
		expect(await requests[0].json()).toEqual({ role: { name: "app" } });
	});

	test("branches.delete has no hard_delete input", () => {
		const tool = createNeonTool("branches.delete", { apiKey: "test-key" });
		const schema = z.toJSONSchema(tool.inputSchema);
		expect(schema.properties).not.toHaveProperty("hard_delete");
	});

	test("branches.delete succeeds when cleanup fails after the branch is gone", async () => {
		const operation = (status: string) => ({
			id: "op-1",
			project_id: "p",
			branch_id: "br",
			action: "delete_timeline",
			status,
			failures_count: 0,
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
			total_duration_ms: 0,
		});
		const requests: Request[] = [];
		const tool = createNeonTool("branches.delete", {
			apiKey: "test-key",
			wait: { pollIntervalMs: 1 },
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				if (request.method === "DELETE") {
					return jsonResponse({
						branch: { id: "br" },
						operations: [operation("running")],
					});
				}
				if (request.url.includes("/operations/")) {
					return jsonResponse({ operation: operation("failed") });
				}
				return jsonResponse({ message: "branch not found" }, 404);
			},
		});

		await expect(
			tool.execute({ project_id: "p", branch_id: "br" }),
		).resolves.toEqual({ data: { id: "br" } });
		expect(requests.map((request) => request.method)).toEqual([
			"DELETE",
			"GET",
			"GET",
		]);
	});

	test("postgres.endpoints.restart rejects with the resource and next step when Neon cancels an operation", async () => {
		const operation = (status: string) => ({
			id: "op-1",
			project_id: "p",
			branch_id: "br",
			endpoint_id: "ep",
			action: "promote_replica",
			status,
			failures_count: 0,
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
			total_duration_ms: 0,
		});
		const tool = createNeonTool("postgres.endpoints.restart", {
			apiKey: "test-key",
			wait: { pollIntervalMs: 1 },
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (request.url.includes("/operations/")) {
					return jsonResponse({ operation: operation("cancelled") });
				}
				return jsonResponse({
					endpoint: { id: "ep" },
					operations: [operation("running")],
				});
			},
		});

		await expect(
			tool.execute({ project_id: "p", endpoint_id: "ep" }),
		).rejects.toMatchObject({
			kind: "operation",
			status: "cancelled",
			message: expect.stringContaining(
				"on project p, branch br, compute ep ended with status",
			),
		});
	});

	test("branches.delete returns the deleted branch, or null when Neon answers 204", async () => {
		const branch = {
			id: "br",
			project_id: "p",
			name: "scratch",
			current_state: "ready",
			pending_state: "storage_deleted",
			state_changed_at: "2026-01-01T00:00:00Z",
			creation_source: "console",
			default: false,
			protected: false,
			cpu_used_sec: 0,
			compute_time_seconds: 0,
			active_time_seconds: 0,
			written_data_bytes: 0,
			data_transfer_bytes: 0,
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
		let status = 200;
		const tool = createNeonTool("branches.delete", {
			apiKey: "test-key",
			fetch: async () =>
				status === 204
					? new Response(null, { status })
					: jsonResponse({ branch, operations: [] }),
		});
		const published = toMcpOutputSchema(tool.outputSchema);

		const deleted = await tool.execute({
			project_id: "p",
			branch_id: "br",
		});
		expect(deleted).toEqual({ data: branch });
		expect(published["~standard"].validate(deleted)).toEqual({
			value: deleted,
		});
		status = 204;
		const missing = await tool.execute({
			project_id: "p",
			branch_id: "br",
		});
		expect(missing).toEqual({ data: null });
		expect(published["~standard"].validate(missing)).toEqual({
			value: missing,
		});
	});
});
