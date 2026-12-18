import { describe, expect } from "vitest";
import {
	defineConfig,
	inspect,
	type NeonApi,
	PushConflictError,
	plan,
	pushConfig,
} from "../src/v1.js";
import {
	bootstrapProject,
	DEFAULT_REGION,
	detectApiKeyScope,
	e2eTest,
	makeRealApi,
	uniqueProjectName,
} from "./helpers.js";

const EXTENSIONS = ["lakebase_text", "lakebase_vector", "vector"];

async function defaultBranchId(
	api: NeonApi,
	projectId: string,
): Promise<string> {
	const branch = (await api.listBranches(projectId)).find((b) => b.isDefault);
	if (!branch) throw new Error("missing default branch");
	return branch.id;
}

async function installed(
	api: NeonApi,
	projectId: string,
	branchId: string,
): Promise<string[]> {
	if (!api.listDatabaseExtensions)
		throw new Error("adapter lacks extensions");
	const rows = await api.listDatabaseExtensions(
		projectId,
		branchId,
		"neondb",
		EXTENSIONS,
	);
	return rows.filter((r) => r.installedVersion).map((r) => r.name);
}

/** Runs DDL as the database owner over the HTTP SQL endpoint, independent of the adapter. */
async function ownerSql(
	api: NeonApi,
	projectId: string,
	branchId: string,
	statements: string[],
): Promise<void> {
	const { uri } = await api.getConnectionUri(projectId, {
		branchId,
		databaseName: "neondb",
		roleName: "neondb_owner",
		pooled: false,
	});
	const host = new URL(uri).hostname.replace(/^[^.]+\./, "api.");
	const res = await fetch(`https://${host}/sql`, {
		method: "POST",
		headers: { "Neon-Connection-String": uri },
		body: JSON.stringify({
			queries: statements.map((query) => ({ query, params: [] })),
		}),
		redirect: "error",
	});
	if (!res.ok) {
		throw new Error(
			`SQL failed with HTTP ${res.status}: ${await res.text()}`,
		);
	}
}

describe("e2e — search toggle", () => {
	e2eTest(
		"installs Lakebase Search, inherits it on a child branch, and drops it only when no index depends on it",
		async ({ track }) => {
			const scope = await detectApiKeyScope();
			if (scope.kind !== "org-or-user") return;
			const api = makeRealApi();
			const projectId = await bootstrapProject(api, {
				name: uniqueProjectName("search"),
				region: DEFAULT_REGION,
				pgVersion: 17,
			});
			track(projectId);
			const branchId = await defaultBranchId(api, projectId);
			const on = defineConfig({ search: true });
			const off = defineConfig({ search: false });
			const detected = async () =>
				(await inspect({ api, projectId, branchId, search: true }))
					.config.search;

			const planned = await plan(on, { api, projectId, branchId });
			expect(planned.applied).toContainEqual({
				kind: "service",
				action: "create",
				identifier: "search",
				details: {
					databaseName: "neondb",
					extensions: ["lakebase_vector", "lakebase_text"],
				},
			});
			expect(await installed(api, projectId, branchId)).toEqual([]);
			expect(await detected()).toBeUndefined();

			await pushConfig(on, { api, projectId, branchId });
			expect(await installed(api, projectId, branchId)).toEqual(
				EXTENSIONS,
			);
			expect(await detected()).toBe(true);

			const again = await plan(on, { api, projectId, branchId });
			expect(again.applied.some((c) => c.identifier === "search")).toBe(
				false,
			);

			const child = await api.createBranch(projectId, {
				name: "search-child",
				parentId: branchId,
			});
			const childPlan = await plan(on, {
				api,
				projectId,
				branchId: child.branch.id,
			});
			expect(
				childPlan.applied.some((c) => c.identifier === "search"),
			).toBe(false);

			await expect(
				pushConfig(off, { api, projectId, branchId }),
			).rejects.toBeInstanceOf(PushConflictError);

			await ownerSql(api, projectId, branchId, [
				"CREATE TABLE docs (id int PRIMARY KEY, embedding vector(3))",
				"CREATE INDEX docs_embedding_idx ON docs USING lakebase_ann (embedding vector_cosine_ops)",
			]);
			await expect(
				pushConfig(off, {
					api,
					projectId,
					branchId,
					updateExisting: true,
				}),
			).rejects.toMatchObject({
				message: expect.stringMatching(
					/cannot drop extension lakebase_vector because other objects depend on it"\. Detail: index docs_embedding_idx depends on .*Postgres rolled back the transaction, so nothing changed\.$/s,
				),
				details: { sqlState: "2BP01" },
			});
			// lakebase_text drops first, so it is still installed only if the transaction rolled back.
			expect(await installed(api, projectId, branchId)).toEqual(
				EXTENSIONS,
			);

			await ownerSql(api, projectId, branchId, ["DROP TABLE docs"]);
			const dropped = await pushConfig(off, {
				api,
				projectId,
				branchId,
				updateExisting: true,
			});
			expect(dropped.applied).toContainEqual({
				kind: "service",
				action: "delete",
				identifier: "search",
				details: {
					databaseName: "neondb",
					extensions: ["lakebase_text", "lakebase_vector"],
				},
			});
			expect(await installed(api, projectId, branchId)).toEqual([
				"vector",
			]);
			expect(await detected()).toBeUndefined();
			expect(await installed(api, projectId, child.branch.id)).toEqual(
				EXTENSIONS,
			);
		},
		300_000,
	);

	e2eTest("installs Lakebase Search on Postgres 16", async ({ track }) => {
		const scope = await detectApiKeyScope();
		if (scope.kind !== "org-or-user") return;
		const api = makeRealApi();
		const projectId = await bootstrapProject(api, {
			name: uniqueProjectName("search-pg16"),
			region: DEFAULT_REGION,
			pgVersion: 16,
		});
		track(projectId);
		const branchId = await defaultBranchId(api, projectId);

		await pushConfig(defineConfig({ search: true }), {
			api,
			projectId,
			branchId,
		});
		expect(await installed(api, projectId, branchId)).toEqual(EXTENSIONS);
	});

	e2eTest(
		"reports Postgres 15 as a conflict without touching the database",
		async ({ track }) => {
			const scope = await detectApiKeyScope();
			if (scope.kind !== "org-or-user") return;
			const api = makeRealApi();
			const projectId = await bootstrapProject(api, {
				name: uniqueProjectName("search-pg15"),
				region: DEFAULT_REGION,
				pgVersion: 15,
			});
			track(projectId);
			const branchId = await defaultBranchId(api, projectId);

			const error = await pushConfig(defineConfig({ search: true }), {
				api,
				projectId,
				branchId,
				updateExisting: true,
			}).catch((err: unknown) => err);
			expect(error).toBeInstanceOf(PushConflictError);
			expect((error as PushConflictError).message).toContain(
				"Lakebase Search requires Postgres 16 or later. This project runs Postgres 15.",
			);
			expect((error as PushConflictError).message).not.toContain(
				"--update-existing",
			);
			expect(await installed(api, projectId, branchId)).toEqual([]);
		},
	);
});
