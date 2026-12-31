import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import {
	configuredBaseUrl,
	configuredOrgId,
	createProject,
	deleteProject,
	requireApiKey,
	uniqueProjectName,
} from "@neon/e2e-harness";
import { enableNeonAuth } from "@neon/e2e-harness/auth";
import {
	createNeonClient,
	NeonClientError,
	NeonNotFoundError,
} from "@neon/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNeonTools } from "../src/index.js";
import type { NeonTool } from "../src/lib/operation.js";
import { registerNeonTools } from "../src/mcp.js";
import { holdingOutputContract } from "./output-contract.js";

const OAUTH_SECRET = "e2e-oauth-client-secret-value";
const SMTP_PASSWORD = "e2e-smtp-password-value";

/**
 * The custom tools against one project: Neon Auth enabled on the default branch with a
 * Google provider and an SMTP server that carry real secret values, and a second branch
 * created before Neon Auth (a later branch inherits it) for the not-found path.
 */
describe.sequential("e2e — @neon/tools custom tools", () => {
	const neon = createNeonClient({
		apiKey: requireApiKey(),
		baseUrl: configuredBaseUrl(),
		throwOnError: true,
	});
	const tools = holdingOutputContract(
		createNeonTools({
			apiKey: requireApiKey(),
			baseUrl: configuredBaseUrl(),
			tools: [
				"user.organizations",
				"auth.getConfig",
				"resources.search",
				"resources.fetch",
			],
		}),
	);
	const projectName = uniqueProjectName("tools-custom");
	let projectId: string;
	let mainBranchId: string;
	let plainBranchId: string;
	const plainBranchName = `${projectName}-plain`;

	beforeAll(async () => {
		projectId = await createProject({ name: projectName });
		const main = await neon.branches.getDefault({ projectId });
		mainBranchId = main.id;
		const plain = await neon.branches.create({
			projectId,
			name: plainBranchName,
		});
		plainBranchId = plain.id;
		await enableNeonAuth(projectId, mainBranchId);
		const ids = { projectId, branchId: mainBranchId };
		await neon.auth.oauthProviders.update({
			...ids,
			providerId: "google",
			client_id: "e2e-client-id",
			client_secret: OAUTH_SECRET,
		});
		await neon.auth.emailProvider.update({
			...ids,
			type: "standard",
			host: "smtp.example.com",
			port: 587,
			username: "e2e-user",
			password: SMTP_PASSWORD,
			sender_email: "e2e@example.com",
			sender_name: "E2E",
		});
	});

	afterAll(async () => {
		if (projectId) await deleteProject(projectId);
	});

	it("auth.getConfig reads the default branch and returns the secrets the API returns", async () => {
		const ids = { projectId, branchId: mainBranchId };
		const apiProviders = await neon.auth.oauthProviders.list(ids);
		const apiGoogle = apiProviders.find(
			(provider) => provider.id === "google",
		);
		const apiEmail = await neon.auth.emailProvider.get(ids);
		const apiPassword =
			apiEmail.type === "standard" ? (apiEmail.password ?? null) : null;

		const { data } = await tools["auth.getConfig"].execute({
			project_id: projectId,
		});
		expect(data.branch_id).toBe(mainBranchId);
		expect(data.branch_name).toBe("main");
		expect(data.integration.auth_provider).toBe("better_auth");
		expect(data.auth_methods.email_password?.allow_sign_up).toBe(true);
		expect(data.oauth_providers).toContainEqual({
			id: "google",
			type: "standard",
			client_id: "e2e-client-id",
			client_secret: apiGoogle?.client_secret ?? null,
		});
		expect(data.email_provider).toEqual({
			type: "standard",
			host: "smtp.example.com",
			port: 587,
			username: "e2e-user",
			password: apiPassword,
			sender_email: "e2e@example.com",
			sender_name: "E2E",
		});
		expect(data).toHaveProperty("logs_export");
		expect(data).not.toHaveProperty("_errors");
	});

	it("auth.getConfig with secrets: setup hides the stored secrets the API returned", async () => {
		const { data } = await tools["auth.getConfig"].execute(
			{ project_id: projectId },
			{ secrets: "setup" },
		);
		const google = data.oauth_providers.find(
			(provider) => provider.id === "google",
		);
		expect(google?.client_secret).toBe("***redacted***");
		expect(data.email_provider?.type).toBe("standard");
		const serialized = JSON.stringify(data);
		expect(serialized).not.toContain(OAUTH_SECRET);
		expect(serialized).not.toContain(SMTP_PASSWORD);
	});

	it("secrets: setup hides the stored secrets in the Neon Auth settings tools", async () => {
		const redacting = createNeonTools({
			apiKey: requireApiKey(),
			baseUrl: configuredBaseUrl(),
			tools: ["auth.emailProvider.get", "auth.plugins.get"],
			secrets: "setup",
		});
		const ids = { project_id: projectId, branch_id: mainBranchId };

		const { data: email } =
			await redacting["auth.emailProvider.get"].execute(ids);
		const { data: plugins } =
			await redacting["auth.plugins.get"].execute(ids);

		expect(email.type).toBe("standard");
		expect(JSON.stringify([email, plugins])).not.toContain(SMTP_PASSWORD);
		expect(JSON.stringify([email, plugins])).not.toContain(OAUTH_SECRET);
		expect(
			plugins.oauth_providers?.find(
				(provider) => provider.id === "google",
			)?.client_secret,
		).toBe("***redacted***");
	});

	it("credentials.create hides the token with secrets: none and shows it with secrets: setup", async () => {
		const seen: unknown[] = [];
		const credentials = createNeonTools({
			apiKey: requireApiKey(),
			baseUrl: configuredBaseUrl(),
			tools: ["credentials.create", "credentials.revoke"],
			secrets: "none",
			onExecute: async ({ execute }) => {
				const result = await execute();
				seen.push(result.data);
				return result;
			},
		});
		const input = {
			project_id: projectId,
			branch_id: mainBranchId,
			scopes: ["ai_gateway:invoke" as const],
			principal_type: "user" as const,
		};
		const issued: string[] = [];

		try {
			const redacted = await credentials["credentials.create"].execute({
				...input,
				name: "tools-e2e-redacted",
			});
			issued.push(redacted.data.token_id);
			const shown = await credentials["credentials.create"].execute(
				{ ...input, name: "tools-e2e-shown" },
				{ secrets: "setup" },
			);
			issued.push(shown.data.token_id);

			expect(redacted.data.api_token).toBe("***redacted***");
			expect(redacted.data.token_id).toMatch(/\S/u);
			expect(shown.data.api_token).toMatch(/^nt_live_/u);
			expect(seen[0]).toMatchObject({ api_token: "***redacted***" });
		} finally {
			for (const tokenId of issued) {
				await credentials["credentials.revoke"].execute({
					project_id: projectId,
					branch_id: mainBranchId,
					token_id: tokenId,
				});
			}
		}
	});

	it("auth.getConfig throws NeonNotFoundError for a branch without Neon Auth", async () => {
		await expect(
			tools["auth.getConfig"].execute({
				project_id: projectId,
				branch_id: plainBranchId,
			}),
		).rejects.toBeInstanceOf(NeonNotFoundError);
	});

	it("resources.search finds the project and its branches by name", async () => {
		const { data } = await tools["resources.search"].execute({
			query: projectName.toUpperCase(),
		});
		expect(Object.keys(data)).toEqual(["results"]);
		expect(data.results).toContainEqual({
			id: `project:${projectId}`,
			title: projectName,
			url: expect.stringContaining(`/app/projects/${projectId}`),
		});
		expect(data.results).toContainEqual({
			id: `branch:${projectId}/${plainBranchId}`,
			title: plainBranchName,
			url: expect.stringContaining(
				`/app/projects/${projectId}/branches/${plainBranchId}`,
			),
		});
	});

	it("resources.search matches ids", async () => {
		const { data } = await tools["resources.search"].execute({
			query: mainBranchId,
		});
		expect(data.results.map((result) => result.id)).toEqual([
			`branch:${projectId}/${mainBranchId}`,
		]);
	});

	it("resources.search and resources.fetch find a compute endpoint by id and by pooled host", async () => {
		const [endpoint] = await neon.postgres.endpoints.listByBranch({
			projectId,
			branchId: mainBranchId,
		});
		if (endpoint === undefined) throw new Error("main has no endpoint");
		const resultId = `endpoint:${projectId}/${endpoint.id}`;

		const byId = await tools["resources.search"].execute({
			query: endpoint.id.toUpperCase(),
		});
		expect(byId.data.results).toContainEqual({
			id: resultId,
			title: `${endpoint.id} (${endpoint.type})`,
			url: expect.stringContaining(
				`/app/projects/${projectId}/branches/${mainBranchId}`,
			),
		});

		const pooledHost = endpoint.host.replace(
			endpoint.id,
			`${endpoint.id}-pooler`,
		);
		const byHost = await tools["resources.search"].execute({
			query: pooledHost,
		});
		expect(byHost.data.results.map((result) => result.id)).toEqual([
			resultId,
		]);

		const { data } = await tools["resources.fetch"].execute({
			id: resultId,
		});
		expect(data).toMatchObject({
			id: resultId,
			title: `${endpoint.id} (${endpoint.type})`,
			metadata: { endpoint: { id: endpoint.id, host: endpoint.host } },
		});
		expect(data.text).toContain(`- Host: ${endpoint.host}`);
	});

	it("resources.search and resources.fetch find a snapshot by name", async () => {
		const snapshotName = `${projectName}-snap`;
		const snapshot = await neon.snapshots.create({
			projectId,
			branchId: mainBranchId,
			name: snapshotName,
		});
		const resultId = `snapshot:${projectId}/${snapshot.id}`;

		const { data: found } = await tools["resources.search"].execute({
			query: snapshotName,
		});
		expect(found.results).toContainEqual({
			id: resultId,
			title: snapshotName,
			url: expect.stringContaining(`/app/projects/${projectId}`),
		});

		const { data } = await tools["resources.fetch"].execute({
			id: resultId,
		});
		expect(data).toMatchObject({
			id: resultId,
			title: snapshotName,
			metadata: { snapshot: { id: snapshot.id, name: snapshotName } },
		});
	});

	it("resources.fetch returns an organization's details", async () => {
		const orgs = await neon.user.organizations();
		const org = orgs[0];
		if (org === undefined) throw new Error("The key sees no organization");
		const { data } = await tools["resources.fetch"].execute({
			id: `org:${org.id}`,
		});
		expect(data).toEqual({
			id: `org:${org.id}`,
			title: org.name,
			text: expect.stringContaining("**Organization Details**"),
			url: expect.stringContaining(`/app/${org.id}/projects`),
			metadata: expect.objectContaining({
				organization: expect.objectContaining({ id: org.id }),
			}),
		});
		expect(data.text).toContain(`- ID: ${org.id}`);
		const { metadata } = data;
		if (!("projects" in metadata))
			throw new Error("Not organization metadata");
		expect(data.text).toContain(`- Projects: ${metadata.projects.length}`);
		expect(metadata.projects.length).toBeGreaterThan(0);
	});

	it("resources.fetch returns a project's details and branches", async () => {
		const { data } = await tools["resources.fetch"].execute({
			id: `project:${projectId}`,
		});
		expect(data.id).toBe(`project:${projectId}`);
		expect(data.title).toBe(projectName);
		expect(data.url).toContain(`/app/projects/${projectId}`);
		expect(data.text).toContain("**Project Details**");
		expect(data.text).toContain("- Default Branch: main");
		const { metadata } = data;
		if (!("project" in metadata)) throw new Error("Not project metadata");
		expect(metadata.project.id).toBe(projectId);
		expect(metadata.branches.map((branch) => branch.id).sort()).toEqual(
			[mainBranchId, plainBranchId].sort(),
		);
	});

	it("resources.fetch describes a branch, including its database tree", async () => {
		const { data } = await tools["resources.fetch"].execute({
			id: `branch:${projectId}/${plainBranchId}`,
		});
		expect(data.id).toBe(`branch:${projectId}/${plainBranchId}`);
		expect(data.title).toBe(plainBranchName);
		expect(data.url).toContain(
			`/app/projects/${projectId}/branches/${plainBranchId}`,
		);
		expect(data.text).toContain("Branch Details:");
		expect(data.text).toContain("Database Structure:");
		const { metadata } = data;
		if (!("branch" in metadata)) throw new Error("Not branch metadata");
		expect(metadata.branch.id).toBe(plainBranchId);
		expect(JSON.stringify(metadata.database_structure)).toContain(
			"neondb (DATABASE)",
		);
	});

	it("projects.list without a limit reads the org in pages of 100", async () => {
		const listRequests: string[] = [];
		const recorded = createNeonTools({
			apiKey: requireApiKey(),
			baseUrl: configuredBaseUrl(),
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (new URL(request.url).pathname.endsWith("/projects")) {
					listRequests.push(request.url);
				}
				return fetch(request);
			},
			tools: ["projects.list"],
		});

		const { data } = await recorded["projects.list"].execute({
			org_id: configuredOrgId(),
		});

		expect(data.map((project) => project.id)).toContain(projectId);
		expect(listRequests[0]).toContain("limit=100");
		expect(listRequests).toHaveLength(Math.ceil(data.length / 100) + 1);
	});

	it("resources.fetch rejects an id without a known prefix", async () => {
		const failure = tools["resources.fetch"].execute({ id: "nope:123" });
		await expect(failure).rejects.toBeInstanceOf(NeonClientError);
		await expect(failure).rejects.toThrow(
			'Invalid ID format: "nope:123". Expected format: org:*, project:*, branch:<project>/<branch>, endpoint:<project>/<endpoint>, or snapshot:<project>/<snapshot>',
		);
	});

	it("user.organizations returns and filters the organizations the key can access", async () => {
		const { data } = await tools["user.organizations"].execute({});
		const orgId = configuredOrgId();
		if (orgId !== undefined) {
			expect(data.map((org) => org.id)).toContain(orgId);
		}
		expect(data.length).toBeGreaterThan(0);
		const first = data[0];
		const { data: filtered } = await tools["user.organizations"].execute({
			search: first.id.slice(-6).toUpperCase(),
		});
		expect(filtered.map((org) => org.id)).toContain(first.id);
		const { data: none } = await tools["user.organizations"].execute({
			search: "no-organization-matches-this",
		});
		expect(none).toEqual([]);
	});

	const catalogReadIds = [
		"projects.list",
		"projects.count",
		"projects.get",
		"projects.permissions.list",
		"branches.list",
		"branches.get",
		"branches.getDefault",
		"branches.compareSchema",
		"postgres.endpoints.list",
		"postgres.endpoints.listByBranch",
		"postgres.roles.list",
		"postgres.roles.get",
		"postgres.databases.list",
		"postgres.databases.get",
		"snapshots.list",
		"snapshots.getSchedule",
		"operations.list",
		"auth.get",
		"auth.oauthProviders.list",
		"auth.trustedDomains.list",
		"auth.allowLocalhost.get",
		"auth.emailAndPassword.get",
		"auth.emailProvider.get",
		"auth.plugins.get",
		"auth.webhooks.get",
		"organizations.get",
		"organizations.members.list",
		"incidents.list",
	] as const;

	const catalogReadInput: Record<
		(typeof catalogReadIds)[number],
		() => Record<string, unknown>
	> = {
		"projects.list": () => ({ org_id: configuredOrgId(), limit: 5 }),
		"projects.count": () => ({ org_id: configuredOrgId() }),
		"projects.get": () => ({ project_id: projectId }),
		"projects.permissions.list": () => ({ project_id: projectId }),
		"branches.list": () => ({ project_id: projectId }),
		"branches.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"branches.getDefault": () => ({ project_id: projectId }),
		"branches.compareSchema": () => ({
			project_id: projectId,
			branch_id: plainBranchId,
			database_name: "neondb",
		}),
		"postgres.endpoints.list": () => ({ project_id: projectId }),
		"postgres.endpoints.listByBranch": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"postgres.roles.list": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"postgres.roles.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
			role_name: "neondb_owner",
		}),
		"postgres.databases.list": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"postgres.databases.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
			database_name: "neondb",
		}),
		"snapshots.list": () => ({ project_id: projectId }),
		"snapshots.getSchedule": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"operations.list": () => ({ project_id: projectId }),
		"auth.get": () => ({ project_id: projectId, branch_id: mainBranchId }),
		"auth.oauthProviders.list": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"auth.trustedDomains.list": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"auth.allowLocalhost.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"auth.emailAndPassword.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"auth.emailProvider.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"auth.plugins.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"auth.webhooks.get": () => ({
			project_id: projectId,
			branch_id: mainBranchId,
		}),
		"organizations.get": () => ({ org_id: configuredOrgId() }),
		"organizations.members.list": () => ({ org_id: configuredOrgId() }),
		"incidents.list": () => ({}),
	};

	it.each(
		catalogReadIds,
	)("%s results hold the published output schema", async (id) => {
		const catalog: Readonly<Record<string, NeonTool>> =
			holdingOutputContract(
				createNeonTools({
					apiKey: requireApiKey(),
					baseUrl: configuredBaseUrl(),
					tools: [id],
				}),
			);
		const tool = catalog[id];
		if (tool === undefined)
			throw new Error(`createNeonTools omitted ${id}`);
		await tool.execute(catalogReadInput[id]());
	});

	it("the custom tools work over MCP", async () => {
		const server = new McpServer({ name: "e2e", version: "1.0.0" });
		registerNeonTools(server, tools);
		const client = new Client({ name: "e2e-client", version: "1.0.0" });
		const [clientTransport, serverTransport] =
			InMemoryTransport.createLinkedPair();
		await Promise.all([
			server.connect(serverTransport),
			client.connect(clientTransport),
		]);
		try {
			const listed = await client.listTools();
			expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
				"fetch_resources",
				"get_config_auth",
				"organizations_user",
				"search_resources",
			]);
			const called = await client.callTool({
				name: "get_config_auth",
				arguments: { project_id: projectId, branch_id: mainBranchId },
			});
			expect(called.isError).not.toBe(true);
			expect(JSON.stringify(called.structuredContent)).toContain(
				"e2e-client-id",
			);
		} finally {
			await client.close();
			await server.close();
		}
	});
});
