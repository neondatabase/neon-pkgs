import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BranchTarget,
	type Config,
	type DeployFunctionInput,
	defineConfig,
	ErrorCode,
	type FunctionBundler,
	type NeonFunctionDeploymentSnapshot,
	PlatformError,
	PushConflictError,
} from "@neon/config";
import { zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { FakeNeonApi } from "./fake-neon-api.js";
import { apply, plan } from "./operations.js";
import { pushConfig, rewriteFunctionEnvError } from "./push-config.js";

// A real on-disk function source so `buildFunctionBundle` (real esbuild) has something to
// bundle. We avoid mocks per the project's no-mocks rule: the deploy path runs esbuild for
// real against this trivial handler.
let fnSource: string;
let fnTmpDir: string;
beforeAll(() => {
	fnTmpDir = mkdtempSync(join(tmpdir(), "neon-fn-"));
	fnSource = join(fnTmpDir, "hello-world.ts");
	writeFileSync(
		fnSource,
		"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
	);
});
afterAll(() => {
	rmSync(fnTmpDir, { recursive: true, force: true });
});

function seededFake(opts?: {
	protected?: boolean;
	branches?: Array<{
		id: string;
		name: string;
		isDefault: boolean;
		protected?: boolean;
	}>;
}) {
	const api = new FakeNeonApi();
	const projectId = "proj-push";
	const branches = opts?.branches ?? [
		{
			id: "br-main",
			name: "main",
			isDefault: true,
			protected: opts?.protected ?? false,
		},
	];
	api.seedProject({
		project: {
			id: projectId,
			name: "push-test",
			regionId: "aws-us-east-1",
			pgVersion: 17,
			orgId: "org-push",
		},
		branches: branches.map((branch) => ({
			branch: {
				id: branch.id,
				name: branch.name,
				isDefault: branch.isDefault,
				protected: branch.protected ?? opts?.protected ?? false,
			},
		})),
	});
	return { api, projectId };
}

async function withFastFunctionPoll<T>(
	run: () => Promise<T>,
	opts?: { timeoutMs?: string },
): Promise<T> {
	const previousTimeout = process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS;
	const previousInterval = process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS;
	process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS = opts?.timeoutMs ?? "400";
	process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS = "5";
	try {
		return await run();
	} finally {
		if (previousTimeout === undefined) {
			delete process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS;
		} else {
			process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS = previousTimeout;
		}
		if (previousInterval === undefined) {
			delete process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS;
		} else {
			process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS = previousInterval;
		}
	}
}

function stubFunctionDeploymentReads(
	api: FakeNeonApi,
	slug: string,
	sequence: NeonFunctionDeploymentSnapshot[],
): void {
	const originalGet = api.getBranchFunction?.bind(api);
	let index = 0;
	api.getBranchFunction = async (projectId, branchId, fnSlug) => {
		const fn = await originalGet?.(projectId, branchId, fnSlug);
		if (!fn) throw new Error("missing function");
		if (fnSlug !== slug) return fn;
		const currentDeployment =
			sequence[Math.min(index, sequence.length - 1)];
		index += 1;
		return { ...fn, currentDeployment };
	};
}

describe("pushConfig", () => {
	test("applies branch-scoped service enables to the selected branch", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			auth: {},
			dataApi: {},
			branch: (branch) => ({
				postgres: {
					computeSettings: {
						autoscalingLimitMaxCu: branch.name === "main" ? 4 : 1,
					},
				},
			}),
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});

		expect(result.branchName).toBe("main");
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					identifier: "auth",
				}),
				expect.objectContaining({
					kind: "service",
					identifier: "dataApi",
				}),
			]),
		);
		expect(
			api.history.some(
				(h) => h.method === "enableNeonAuth" && h.args[1] === "br-main",
			),
		).toBe(true);
	});

	test("auth with a Neon-Auth Data API creates the Data API first, then reads back its Neon Auth", async () => {
		const { api, projectId } = seededFake();

		const result = await pushConfig(
			defineConfig({ auth: true, dataApi: true }),
			{ api, projectId, branchId: "br-main" },
		);

		const mutations = api.history
			.map((h) => h.method)
			.filter(
				(method) =>
					method === "enableNeonAuth" ||
					method === "enableProjectBranchDataApi",
			);
		expect(mutations).toEqual([
			"enableProjectBranchDataApi",
			"enableNeonAuth",
		]);
		expect(
			result.applied
				.filter((change) => change.kind === "service")
				.map((change) => change.identifier),
		).toEqual(["dataApi", "auth"]);
		expect(await api.getNeonAuth(projectId, "br-main")).toMatchObject({
			projectId: "auth-br-main",
		});
	});

	test("a Neon-Auth Data API create provisions Neon Auth only when the project has none", async () => {
		const { api, projectId } = seededFake({
			branches: [
				{ id: "br-main", name: "main", isDefault: true },
				{ id: "br-dev", name: "dev", isDefault: false },
			],
		});

		await api.enableProjectBranchDataApi(projectId, "br-main", "neondb", {
			authProvider: "neon",
		});
		await api.enableProjectBranchDataApi(projectId, "br-dev", "neondb", {
			authProvider: "neon",
		});

		expect(await api.getNeonAuth(projectId, "br-main")).not.toBeNull();
		expect(await api.getNeonAuth(projectId, "br-dev")).toBeNull();
	});

	test("fails when the Data API sets up Neon Auth with a provider other than better_auth", async () => {
		const { api, projectId } = seededFake();
		api.dataApiNeonAuthProvider = "stack";

		await expect(
			pushConfig(defineConfig({ auth: true, dataApi: true }), {
				api,
				projectId,
				branchId: "br-main",
			}),
		).rejects.toThrow(
			'Neon Auth on branch main was set up with the "stack" provider, and `auth` in neon.ts expects "better_auth". Running the push again applies the remaining changes, and Neon Auth keeps the "stack" provider.',
		);
	});

	test("auth with a Neon-Auth Data API still creates the branch's Neon Auth when another branch has it", async () => {
		const { api, projectId } = seededFake({
			branches: [
				{ id: "br-main", name: "main", isDefault: true },
				{ id: "br-dev", name: "dev", isDefault: false },
			],
		});
		api.seedNeonAuth(projectId, "br-main", {
			projectId: "auth-br-main",
			jwksUrl: "https://api.fake.neon.tech/auth/jwks.json",
		});

		await pushConfig(defineConfig({ auth: true, dataApi: true }), {
			api,
			projectId,
			branchId: "br-dev",
		});

		expect(await api.getNeonAuth(projectId, "br-dev")).toMatchObject({
			projectId: "auth-br-dev",
		});
	});

	test("enabling the Data API forwards the create-time auth wiring + settings", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			dataApi: {
				authProvider: "external",
				jwksUrl: "https://idp.example.com/.well-known/jwks.json",
				providerName: "Clerk",
				settings: { dbMaxRows: 1000, dbSchemas: ["public", "api"] },
			},
		});

		await pushConfig(config, { api, projectId, branchId: "br-main" });

		const enable = api.history.find(
			(h) => h.method === "enableProjectBranchDataApi",
		);
		expect(enable?.args[3]).toEqual({
			authProvider: "external",
			jwksUrl: "https://idp.example.com/.well-known/jwks.json",
			providerName: "Clerk",
			settings: { dbMaxRows: 1000, dbSchemas: ["public", "api"] },
		});
	});

	test("Data API settings drift needs --update-existing (conflict otherwise, update with it)", async () => {
		const config = defineConfig({
			auth: true,
			dataApi: { settings: { dbMaxRows: 1000 } },
		});

		// Seed an already-enabled Data API with different settings.
		const seedEnabled = () => {
			const { api, projectId } = seededFake();
			api.seedNeonAuth("proj-push", "br-main", {
				projectId: "auth-br-main",
				jwksUrl: "https://api.fake.neon.tech/auth/jwks.json",
			});
			api.seedNeonDataApi("proj-push", "br-main", "neondb", {
				url: "https://br-main.fake.neon.tech/data-api/neondb",
				status: "ready",
				settings: { dbMaxRows: 100, serverTimingEnabled: true },
			});
			return { api, projectId };
		};

		// Without updateExisting → conflict (no mutation).
		const noFlag = seedEnabled();
		await expect(
			pushConfig(config, {
				api: noFlag.api,
				projectId: noFlag.projectId,
				branchId: "br-main",
			}),
		).rejects.toBeInstanceOf(PushConflictError);
		expect(
			noFlag.api.history.some(
				(h) => h.method === "updateProjectBranchDataApi",
			),
		).toBe(false);

		// With updateExisting → settings update is applied.
		const withFlag = seedEnabled();
		const result = await pushConfig(config, {
			api: withFlag.api,
			projectId: withFlag.projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		const update = withFlag.api.history.find(
			(h) => h.method === "updateProjectBranchDataApi",
		);
		expect(update?.args[3]).toEqual({
			dbMaxRows: 1000,
			serverTimingEnabled: true,
		});
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					action: "update",
					identifier: "dataApi",
					details: {
						field: "settings",
						settings: { dbMaxRows: 1000 },
					},
				}),
			]),
		);
	});

	test("explicit dataApi false deletes an existing integration with --update-existing", async () => {
		const seedEnabled = () => {
			const { api, projectId } = seededFake();
			api.seedNeonDataApi("proj-push", "br-main", "neondb", {
				url: "https://br-main.fake.neon.tech/data-api/neondb",
				status: "ready",
			});
			return { api, projectId };
		};
		const config = defineConfig({ dataApi: false });

		await expect(
			pushConfig(config, {
				...seedEnabled(),
				branchId: "br-main",
			}),
		).rejects.toBeInstanceOf(PushConflictError);

		const withFlag = seedEnabled();
		const result = await pushConfig(config, {
			api: withFlag.api,
			projectId: withFlag.projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		expect(
			withFlag.api.history.some(
				(h) => h.method === "deleteProjectBranchDataApi",
			),
		).toBe(true);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					action: "delete",
					identifier: "dataApi",
				}),
			]),
		);

		const declined = seedEnabled();
		await expect(
			pushConfig(config, {
				api: declined.api,
				projectId: declined.projectId,
				branchId: "br-main",
				confirm: () => false,
			}),
		).rejects.toMatchObject({ code: ErrorCode.PushAborted });
		expect(
			declined.api.history.some(
				(h) => h.method === "deleteProjectBranchDataApi",
			),
		).toBe(false);

		const accepted = seedEnabled();
		await pushConfig(config, {
			api: accepted.api,
			projectId: accepted.projectId,
			branchId: "br-main",
			confirm: () => true,
		});
		expect(
			accepted.api.history.some(
				(h) => h.method === "deleteProjectBranchDataApi",
			),
		).toBe(true);

		const dry = seedEnabled();
		const planned = await pushConfig(config, {
			api: dry.api,
			projectId: dry.projectId,
			branchId: "br-main",
			updateExisting: true,
			dryRun: true,
		});
		expect(
			dry.api.history.some(
				(h) => h.method === "deleteProjectBranchDataApi",
			),
		).toBe(false);
		expect(planned.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					action: "delete",
					identifier: "dataApi",
				}),
			]),
		);
	});

	test("omitted dataApi leaves an existing integration alone", async () => {
		const { api, projectId } = seededFake();
		api.seedNeonDataApi("proj-push", "br-main", "neondb", {
			url: "https://br-main.fake.neon.tech/data-api/neondb",
			status: "ready",
		});
		const result = await pushConfig(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		expect(api.history.some((h) => h.method === "getNeonDataApi")).toBe(
			false,
		);
		expect(
			api.history.some((h) => h.method === "deleteProjectBranchDataApi"),
		).toBe(false);
		expect(result.applied.some((c) => c.identifier === "dataApi")).toBe(
			false,
		);
	});

	test("plans and applies Realtime enablement with allowed origins", async () => {
		const config = defineConfig({
			preview: {
				realtime: { allowedOrigins: ["https://app.example.com"] },
			},
		});
		const dry = seededFake();
		const plan = await pushConfig(config, {
			api: dry.api,
			projectId: dry.projectId,
			branchId: "br-main",
			dryRun: true,
		});
		expect(plan.applied).toEqual(
			expect.arrayContaining([
				{
					kind: "service",
					action: "create",
					identifier: "realtime",
					details: {
						allowedOrigins: ["https://app.example.com"],
					},
				},
			]),
		);
		expect(
			dry.api.history.some(
				(h) => h.method === "enableProjectBranchRealtime",
			),
		).toBe(false);

		const live = seededFake();
		const result = await pushConfig(config, {
			api: live.api,
			projectId: live.projectId,
			branchId: "br-main",
		});
		const enable = live.api.history.find(
			(h) => h.method === "enableProjectBranchRealtime",
		);
		expect(enable?.args[2]).toEqual({
			allowedOrigins: ["https://app.example.com"],
		});
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					action: "create",
					identifier: "realtime",
				}),
			]),
		);
		await expect(
			live.api.getProjectBranchRealtime(live.projectId, "br-main"),
		).resolves.toMatchObject({
			enabled: true,
			allowedOrigins: ["https://app.example.com"],
		});
	});

	test("Realtime origin updates and disablement require updateExisting", async () => {
		const seedEnabled = () => {
			const seeded = seededFake();
			seeded.api.seedRealtime(seeded.projectId, "br-main", {
				enabled: true,
				pending: false,
				allowedOrigins: ["https://old.example.com"],
			});
			return seeded;
		};
		const update = defineConfig({
			preview: {
				realtime: { allowedOrigins: ["https://app.example.com"] },
			},
		});
		const noFlag = seedEnabled();
		await expect(
			pushConfig(update, {
				api: noFlag.api,
				projectId: noFlag.projectId,
				branchId: "br-main",
			}),
		).rejects.toBeInstanceOf(PushConflictError);
		expect(
			noFlag.api.history.some(
				(h) => h.method === "enableProjectBranchRealtime",
			),
		).toBe(false);

		const withFlag = seedEnabled();
		const updated = await pushConfig(update, {
			api: withFlag.api,
			projectId: withFlag.projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		expect(updated.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action: "update",
					identifier: "realtime",
				}),
			]),
		);

		const disabled = seedEnabled();
		const disabledResult = await pushConfig(
			defineConfig({ preview: { realtime: false } }),
			{
				api: disabled.api,
				projectId: disabled.projectId,
				branchId: "br-main",
				updateExisting: true,
			},
		);
		expect(disabledResult.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action: "delete",
					identifier: "realtime",
				}),
			]),
		);
		await expect(
			disabled.api.getProjectBranchRealtime(
				disabled.projectId,
				"br-main",
			),
		).resolves.toMatchObject({ enabled: false });
	});

	test("allowedOrigins as a function gets the branch's facts and plans, applies, and conflicts as its list", async () => {
		const seen: BranchTarget[] = [];
		const config = defineConfig({
			preview: {
				realtime: {
					allowedOrigins: (branch) => {
						seen.push(branch);
						return branch.isDefault
							? ["https://app.example.com"]
							: ["*"];
					},
				},
			},
		});
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };

		const planned = await pushConfig(config, { ...options, dryRun: true });
		expect(planned.applied).toContainEqual({
			kind: "service",
			action: "create",
			identifier: "realtime",
			details: { allowedOrigins: ["https://app.example.com"] },
		});
		expect(seen[0]).toMatchObject({
			name: "main",
			id: "br-main",
			exists: true,
			isDefault: true,
			isProtected: false,
		});

		await pushConfig(config, options);
		const again = await pushConfig(config, options);
		expect(again.applied.map((change) => change.action)).toEqual(["noop"]);

		const next = defineConfig({
			preview: {
				realtime: { allowedOrigins: () => ["https://new.example.com"] },
			},
		});
		await expect(pushConfig(next, options)).rejects.toMatchObject({
			conflicts: [
				{
					field: "preview.realtime.allowedOrigins",
					current: ["https://app.example.com"],
					desired: ["https://new.example.com"],
				},
			],
		});
		await pushConfig(next, { ...options, updateExisting: true });
		await expect(
			api.getProjectBranchRealtime(projectId, "br-main"),
		).resolves.toMatchObject({
			allowedOrigins: ["https://new.example.com"],
		});
	});

	describe("search", () => {
		const searchMethods = new Set([
			"listDatabaseExtensions",
			"createDatabaseExtensions",
			"dropDatabaseExtensions",
		]);

		test("plans, applies, and then no-ops search: true", async () => {
			const config = defineConfig({ search: true });
			const { api, projectId } = seededFake();
			const expected = {
				kind: "service",
				action: "create",
				identifier: "search",
				details: {
					databaseName: "neondb",
					extensions: ["lakebase_vector", "lakebase_text"],
				},
			};

			const plan = await pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				dryRun: true,
			});
			expect(plan.applied).toContainEqual(expected);
			expect(
				api.history.some(
					(h) => h.method === "createDatabaseExtensions",
				),
			).toBe(false);

			const applied = await pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
			});
			expect(applied.applied).toContainEqual(expected);
			await expect(
				api.listDatabaseExtensions(projectId, "br-main", "neondb", [
					"lakebase_text",
					"lakebase_vector",
					"vector",
				]),
			).resolves.toEqual([
				{ name: "lakebase_text", installedVersion: "0.1.3" },
				{ name: "lakebase_vector", installedVersion: "1.1.2" },
				{ name: "vector", installedVersion: "0.8.7" },
			]);

			const again = await pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
			});
			expect(again.applied.some((c) => c.identifier === "search")).toBe(
				false,
			);
		});

		test("search: false drops the extensions only with updateExisting", async () => {
			const { api, projectId } = seededFake();
			api.seedExtensions(projectId, "br-main", "neondb", {
				lakebase_text: "0.1.3",
				lakebase_vector: "1.1.2",
				vector: "0.8.7",
			});
			const config = defineConfig({ search: false });

			await expect(
				pushConfig(config, { api, projectId, branchId: "br-main" }),
			).rejects.toBeInstanceOf(PushConflictError);
			expect(
				api.history.some((h) => h.method === "dropDatabaseExtensions"),
			).toBe(false);

			const result = await pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			});
			expect(result.applied).toContainEqual({
				kind: "service",
				action: "delete",
				identifier: "search",
				details: {
					databaseName: "neondb",
					extensions: ["lakebase_text", "lakebase_vector"],
				},
			});
			await expect(
				api.listDatabaseExtensions(projectId, "br-main", "neondb", [
					"lakebase_text",
					"lakebase_vector",
					"vector",
				]),
			).resolves.toEqual([
				{ name: "lakebase_text" },
				{ name: "lakebase_vector" },
				{ name: "vector", installedVersion: "0.8.7" },
			]);
		});

		test("search: true on Postgres 15 is a conflict and changes nothing", async () => {
			const api = new FakeNeonApi();
			api.seedProject({
				project: {
					id: "proj-15",
					name: "pg15",
					regionId: "aws-us-east-1",
					pgVersion: 15,
				},
				branches: [
					{
						branch: {
							id: "br-main",
							name: "main",
							isDefault: true,
						},
					},
				],
			});
			const error = await pushConfig(defineConfig({ search: true }), {
				api,
				projectId: "proj-15",
				branchId: "br-main",
				updateExisting: true,
			}).catch((err: unknown) => err);
			expect(error).toBeInstanceOf(PushConflictError);
			expect((error as PushConflictError).conflicts).toMatchObject([
				{
					field: "search",
					reason: expect.stringContaining(
						"Lakebase Search requires Postgres 16 or later. This project runs Postgres 15.",
					),
				},
			]);
			expect(
				api.history.some(
					(h) => h.method === "createDatabaseExtensions",
				),
			).toBe(false);
		});

		test("uses the branch's only database when it is not neondb", async () => {
			const api = new FakeNeonApi();
			api.seedProject({
				project: {
					id: "proj-db",
					name: "custom-db",
					regionId: "aws-us-east-1",
					pgVersion: 17,
				},
				branches: [
					{
						branch: {
							id: "br-main",
							name: "main",
							isDefault: true,
						},
						roles: [{ name: "app_owner" }],
						databases: [{ name: "app", ownerName: "app_owner" }],
					},
				],
			});
			const result = await pushConfig(defineConfig({ search: true }), {
				api,
				projectId: "proj-db",
				branchId: "br-main",
			});
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					identifier: "search",
					details: {
						databaseName: "app",
						extensions: ["lakebase_vector", "lakebase_text"],
					},
				}),
			);
		});

		test("refuses to pick among several databases when none is neondb", async () => {
			const api = new FakeNeonApi();
			api.seedProject({
				project: {
					id: "proj-dbs",
					name: "two-dbs",
					regionId: "aws-us-east-1",
					pgVersion: 17,
				},
				branches: [
					{
						branch: {
							id: "br-main",
							name: "main",
							isDefault: true,
						},
						roles: [{ name: "app_owner" }],
						databases: [
							{ name: "app", ownerName: "app_owner" },
							{ name: "analytics", ownerName: "app_owner" },
						],
					},
				],
			});
			for (const search of [true, false]) {
				await expect(
					pushConfig(defineConfig({ search }), {
						api,
						projectId: "proj-dbs",
						branchId: "br-main",
						updateExisting: true,
					}),
				).rejects.toMatchObject({
					code: ErrorCode.InvalidConfig,
					message: expect.stringContaining(
						'has 2 databases and none is named "neondb"',
					),
				});
			}
			expect(api.history.some((h) => searchMethods.has(h.method))).toBe(
				false,
			);
		});

		test("a child branch inherits the extensions, so its apply is a no-op", async () => {
			const { api, projectId } = seededFake();
			const config = defineConfig({ search: true });
			await pushConfig(config, { api, projectId, branchId: "br-main" });
			const { branch } = await api.createBranch(projectId, {
				name: "preview",
				parentId: "br-main",
			});
			const result = await pushConfig(config, {
				api,
				projectId,
				branchId: branch.id,
			});
			expect(result.applied.some((c) => c.identifier === "search")).toBe(
				false,
			);
		});

		test("omitted search makes no extension calls", async () => {
			const { api, projectId } = seededFake();
			api.seedExtensions(projectId, "br-main", "neondb", {
				lakebase_text: "0.1.3",
			});
			await pushConfig(defineConfig({}), {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			});
			expect(api.history.some((h) => searchMethods.has(h.method))).toBe(
				false,
			);
		});

		test("an adapter without extension methods fails with a clear error", async () => {
			const { api, projectId } = seededFake();
			const adapter = Object.assign(Object.create(api), {
				listDatabaseExtensions: undefined,
			});
			await expect(
				pushConfig(defineConfig({ search: true }), {
					api: adapter,
					projectId,
					branchId: "br-main",
				}),
			).rejects.toMatchObject({
				code: ErrorCode.FeatureUnavailable,
				message: expect.stringContaining("remove search from neon.ts"),
			});
		});
	});

	test("omitted Realtime does not fetch or mutate its remote state", async () => {
		const { api, projectId } = seededFake();
		api.seedRealtime(projectId, "br-main", {
			enabled: true,
			pending: false,
		});
		await pushConfig(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		expect(
			api.history.some((h) => h.method === "getProjectBranchRealtime"),
		).toBe(false);
		expect(
			api.history.some(
				(h) =>
					h.method === "enableProjectBranchRealtime" ||
					h.method === "disableProjectBranchRealtime",
			),
		).toBe(false);
	});

	test("auth/dataApi changes carry no redundant details (target branch / derived db)", async () => {
		const config = defineConfig({ auth: {}, dataApi: {} });

		// Plan (dry-run) and live apply must agree on the trimmed shape: these are
		// plain branch toggles, so the auto-derived database and the (constant)
		// target branch are not surfaced as change "details".
		const plan = await pushConfig(config, {
			...seededFake(),
			branchId: "br-main",
			dryRun: true,
		});
		const applied = await pushConfig(config, {
			...seededFake(),
			branchId: "br-main",
			updateExisting: true,
		});

		for (const result of [plan, applied]) {
			const auth = result.applied.find((c) => c.identifier === "auth");
			const dataApi = result.applied.find(
				(c) => c.identifier === "dataApi",
			);
			expect(auth).toBeDefined();
			expect(dataApi).toBeDefined();
			expect(auth?.details).toBeUndefined();
			expect(dataApi?.details).toBeUndefined();
		}
	});

	test("reports mutable branch drift as conflict without updateExisting", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		await expect(
			pushConfig(config, { api, projectId, branchId: "br-main" }),
		).rejects.toMatchObject({
			code: ErrorCode.PushConflict,
		});
	});

	test("confirm callback applies mutable drift when user accepts", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		const calls: Array<{
			protectedBranch: boolean;
			overrideUpdates: boolean;
		}> = [];
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			confirm: (ctx) => {
				calls.push({
					protectedBranch: ctx.protectedBranch,
					overrideUpdates: ctx.overrideUpdates,
				});
				return true;
			},
		});

		expect(calls).toEqual([
			{ protectedBranch: false, overrideUpdates: true },
		]);
		expect(
			result.applied.some(
				(c) =>
					c.kind === "branch" &&
					c.action === "update" &&
					c.identifier === "main",
			),
		).toBe(true);
		expect(api.history.some((h) => h.method === "updateEndpoint")).toBe(
			true,
		);
	});

	test("confirm callback returning false aborts with PushAbortedError", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		await expect(
			pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				confirm: () => false,
			}),
		).rejects.toMatchObject({ code: ErrorCode.PushAborted });
		expect(api.history.some((h) => h.method === "updateEndpoint")).toBe(
			false,
		);
	});

	test("protected branch triggers confirm even when no drift", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const config = defineConfig({ auth: {} });

		const ctxs: Array<{
			protectedBranch: boolean;
			overrideUpdates: boolean;
		}> = [];
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			confirm: (ctx) => {
				ctxs.push({
					protectedBranch: ctx.protectedBranch,
					overrideUpdates: ctx.overrideUpdates,
				});
				return true;
			},
		});

		expect(ctxs).toEqual([
			{ protectedBranch: true, overrideUpdates: false },
		]);
		expect(
			result.applied.some(
				(c) => c.kind === "service" && c.identifier === "auth",
			),
		).toBe(true);
	});

	test("confirm receives the drift it is asked to override", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		let overrides: readonly unknown[] = [];
		await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			confirm: (ctx) => {
				overrides = ctx.overrides;
				return true;
			},
		});

		expect(overrides).toEqual([
			expect.objectContaining({
				kind: "branch",
				identifier: "main",
				field: "computeSettings",
				current: { autoscalingLimitMaxCu: 0.25 },
				desired: { autoscalingLimitMaxCu: 4 },
			}),
		]);
	});

	test("protected-only confirm carries no overrides", async () => {
		const { api, projectId } = seededFake({ protected: true });
		let overrides: readonly unknown[] | undefined;
		await pushConfig(defineConfig({ auth: {} }), {
			api,
			projectId,
			branchId: "br-main",
			confirm: (ctx) => {
				overrides = ctx.overrides;
				return true;
			},
		});

		expect(overrides).toEqual([]);
	});

	test("beforeMutations runs after an approved confirm and before any mutation", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const order: string[] = [];
		let enabledBeforeHook = true;
		await pushConfig(defineConfig({ auth: {} }), {
			api,
			projectId,
			branchId: "br-main",
			confirm: () => {
				order.push("confirm");
				return true;
			},
			beforeMutations: () => {
				order.push("beforeMutations");
				enabledBeforeHook = api.history.some(
					(h) => h.method === "enableNeonAuth",
				);
			},
		});

		expect(order).toEqual(["confirm", "beforeMutations"]);
		expect(enabledBeforeHook).toBe(false);
		expect(api.history.some((h) => h.method === "enableNeonAuth")).toBe(
			true,
		);
	});

	test("beforeMutations does not run when confirm declines", async () => {
		const { api, projectId } = seededFake({ protected: true });
		let ran = false;
		await expect(
			pushConfig(defineConfig({ auth: {} }), {
				api,
				projectId,
				branchId: "br-main",
				confirm: () => false,
				beforeMutations: () => {
					ran = true;
				},
			}),
		).rejects.toMatchObject({ code: ErrorCode.PushAborted });
		expect(ran).toBe(false);
	});

	test("protected branch + drift collapses into a single confirm call", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		const ctxs: Array<{
			protectedBranch: boolean;
			overrideUpdates: boolean;
		}> = [];
		await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			confirm: (ctx) => {
				ctxs.push({
					protectedBranch: ctx.protectedBranch,
					overrideUpdates: ctx.overrideUpdates,
				});
				return true;
			},
		});

		expect(ctxs).toEqual([
			{ protectedBranch: true, overrideUpdates: true },
		]);
	});

	test("allowProtectedBranch + updateExisting skip the confirm callback", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		let called = false;
		await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			allowProtectedBranch: true,
			updateExisting: true,
			confirm: () => {
				called = true;
				return true;
			},
		});

		expect(called).toBe(false);
		expect(api.history.some((h) => h.method === "updateEndpoint")).toBe(
			true,
		);
	});

	test("dryRun never invokes the confirm callback", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});

		let called = false;
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			dryRun: true,
			confirm: () => {
				called = true;
				return true;
			},
		});

		expect(called).toBe(false);
		expect(result.dryRun).toBe(true);
	});

	test("creates buckets and deploys functions; aiGateway needs no provisioning step", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						env: { RESEND_API_KEY: "re_abc" },
					},
				},
				buckets: { uploads: {} },
				aiGateway: {},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					action: "create",
					identifier: "bucket:uploads",
				}),
				expect.objectContaining({
					kind: "service",
					action: "create",
					identifier: "function:fn1",
				}),
			]),
		);
		// The AI Gateway is always available (credential-gated), so enabling it in the
		// policy produces no provisioning step — only a credential scope + env vars.
		expect(result.applied.some((c) => c.identifier === "aiGateway")).toBe(
			false,
		);
		// The function exists and now has an active deployment on the branch.
		const functions = await api.listBranchFunctions(projectId, "br-main");
		expect(functions).toEqual([
			expect.objectContaining({
				slug: "fn1",
				activeDeploymentId: 1,
			}),
		]);
		expect(
			(await api.listBranchBuckets(projectId, "br-main")).map(
				(b) => b.name,
			),
		).toEqual(["uploads"]);
	});

	test("only probes the Preview features the policy declares", async () => {
		const { api, projectId } = seededFake();
		// Policy declares functions only — no buckets, no aiGateway.
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello World", source: fnSource } },
			},
		});

		await pushConfig(config, { api, projectId, branchId: "br-main" });

		const methods = api.history.map((h) => h.method);
		expect(methods).toContain("listBranchFunctions");
		// Buckets are not in the policy, so they are never read — this is what keeps
		// `plan`/`apply` from failing on a Preview feature the user didn't ask for when it's
		// unavailable in the project/region. (The AI Gateway is never probed at all — it is
		// always available and credential-gated, not a per-branch resource.)
		expect(methods).not.toContain("listBranchBuckets");
		expect(methods).not.toContain("listBranchTriggers");
	});

	test("uses an injected bundleFunction instead of the default esbuild bundler", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello World", source: fnSource } },
			},
		});

		const bundled: string[] = [];
		const sentinel = new Uint8Array([1, 2, 3, 4]);
		await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			// A bundler that never touches esbuild — proves the seam is honored.
			bundleFunction: async (fn) => {
				bundled.push(fn.slug);
				return sentinel;
			},
		});

		expect(bundled).toEqual(["fn1"]);
		const deploys = api.history.filter(
			(h) => h.method === "deployBranchFunction",
		);
		expect(deploys).toHaveLength(1);
		const input = (deploys[0].args[3] as { bundle: Uint8Array }).bundle;
		expect(Array.from(input)).toEqual([1, 2, 3, 4]);
	});

	test("deploys a python314 function's bundle with its runtime", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			functions: {
				api: {
					name: "API",
					source: "./api",
					runtime: "python314",
					entrypoint: "main:app",
				},
			},
		});
		const bundled: {
			slug: string;
			runtime: string;
			entrypoint?: string;
		}[] = [];
		await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			waitForFunctionBuilds: false,
			bundleFunction: async (fn) => {
				bundled.push({
					slug: fn.slug,
					runtime: fn.runtime,
					...(fn.entrypoint ? { entrypoint: fn.entrypoint } : {}),
				});
				return new Uint8Array([5, 6]);
			},
		});
		expect(bundled).toEqual([
			{ slug: "api", runtime: "python314", entrypoint: "main:app" },
		]);
		const deploys = api.history.filter(
			(h) => h.method === "deployBranchFunction",
		);
		expect(deploys).toHaveLength(1);
		const input = deploys[0].args[3] as {
			bundle: Uint8Array;
			runtime: string;
		};
		expect(input.runtime).toBe("python314");
		expect(Array.from(input.bundle)).toEqual([5, 6]);
	});

	test("still plans a python314 function on a dry run", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			functions: {
				api: {
					name: "API",
					source: "./api",
					runtime: "python314",
					entrypoint: "main:app",
				},
			},
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			dryRun: true,
		});
		expect(JSON.stringify(result)).toContain("python314");
	});

	describe("declared function env", () => {
		const declaredConfig = (values: Record<string, string | undefined>) =>
			defineConfig({
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						env: {
							LOG_LEVEL: "info",
							TOKEN: { value: values.TOKEN, required: true },
							DSN: {
								value: values.DSN,
								required: "default-branch",
							},
							GUILD: { value: values.GUILD, required: false },
							KEPT: {
								value: values.KEPT,
								required: false,
								onUndefined: "skip",
							},
						},
					},
				},
			});
		const noBundle = async () => new Uint8Array([1]);
		const withPreview = () =>
			seededFake({
				branches: [
					{ id: "br-main", name: "main", isDefault: true },
					{ id: "br-dev", name: "dev", isDefault: false },
				],
			});
		const deployedEnv = (api: FakeNeonApi) =>
			(
				api.history.find((h) => h.method === "deployBranchFunction")
					?.args[3] as { environment: Record<string, string> }
			).environment;

		test("the default branch uploads set values, removes unset optionals, and leaves skip ones out", async () => {
			const { api, projectId } = seededFake();
			await pushConfig(declaredConfig({ TOKEN: "t", DSN: "d" }), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});
			expect(deployedEnv(api)).toEqual({
				LOG_LEVEL: "info",
				TOKEN: "t",
				DSN: "d",
				GUILD: "",
			});
		});

		test('the default branch fails before any change when a "default-branch" value is unset', async () => {
			const { api, projectId } = seededFake();
			await expect(
				pushConfig(declaredConfig({ TOKEN: "t" }), {
					api,
					projectId,
					branchId: "br-main",
					bundleFunction: noBundle,
				}),
			).rejects.toThrow(
				'Environment variable "DSN" for function "fn1" is required and unset.',
			);
			const writes = api.history.filter(
				(h) => !/^(get|list)/.test(h.method),
			);
			expect(writes).toEqual([]);
		});

		test('another branch removes an unset "default-branch" variable', async () => {
			const { api, projectId } = withPreview();
			await pushConfig(declaredConfig({ TOKEN: "t" }), {
				api,
				projectId,
				branchId: "br-dev",
				bundleFunction: noBundle,
			});
			expect(deployedEnv(api)).toMatchObject({ DSN: "", GUILD: "" });
		});

		test.each([
			{ dryRun: true },
			{ dryRun: false },
		])("the function change names the keys it sets and unsets, without values (dryRun: $dryRun)", async ({
			dryRun,
		}) => {
			const { api, projectId } = seededFake();
			const result = await pushConfig(
				declaredConfig({ TOKEN: "secret-token", DSN: "secret-dsn" }),
				{
					api,
					projectId,
					branchId: "br-main",
					bundleFunction: noBundle,
					dryRun,
				},
			);
			const change = result.applied.find(
				(c) => c.identifier === "function:fn1",
			);
			expect(change?.details).toMatchObject({
				envSet: ["DSN", "LOG_LEVEL", "TOKEN"],
				envUnset: ["GUILD"],
			});
			const serialized = JSON.stringify(result);
			expect(serialized).not.toContain("secret-token");
			expect(serialized).not.toContain("secret-dsn");
		});

		test('a literal "" is reported as unset', async () => {
			const { api, projectId } = seededFake();
			const result = await pushConfig(
				defineConfig({
					functions: {
						fn1: {
							name: "Hello World",
							source: fnSource,
							env: { CLEARED: "" },
						},
					},
				}),
				{
					api,
					projectId,
					branchId: "br-main",
					bundleFunction: noBundle,
				},
			);
			expect(
				result.applied.find((c) => c.identifier === "function:fn1")
					?.details,
			).toMatchObject({ envSet: [], envUnset: ["CLEARED"] });
		});

		const typedConfig = () =>
			defineConfig({
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						env: {
							LOG_LEVEL: "info",
							TOKEN: { value: "secret-token", required: true },
							DSN: { value: "d", required: true, type: "secret" },
							REGION: {
								value: "config-region",
								required: true,
								type: "config",
							},
							FLAG: {
								value: undefined,
								required: false,
								type: "config",
							},
							KEPT: {
								value: undefined,
								required: false,
								onUndefined: "skip",
								type: "config",
							},
						},
					},
				},
			});
		const deployInput = (api: FakeNeonApi) =>
			api.history.find((h) => h.method === "deployBranchFunction")
				?.args[3] as DeployFunctionInput;

		test('sends type: "config" variables as config and every other variable as a secret', async () => {
			const { api, projectId } = seededFake();
			await pushConfig(typedConfig(), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});
			const input = deployInput(api);
			expect(input.environment).toEqual({
				LOG_LEVEL: "info",
				TOKEN: "secret-token",
				DSN: "d",
			});
			expect(input.config).toEqual({ REGION: "config-region", FLAG: "" });
		});

		test("a neon.ts without type sends no config", async () => {
			const { api, projectId } = seededFake();
			await pushConfig(declaredConfig({ TOKEN: "t", DSN: "d" }), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});
			expect(deployInput(api)).not.toHaveProperty("config");
		});

		test.each([
			{ dryRun: true },
			{ dryRun: false },
		])("the function change names config keys apart from secrets, without values (dryRun: $dryRun)", async ({
			dryRun,
		}) => {
			const { api, projectId } = seededFake();
			const result = await pushConfig(typedConfig(), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
				dryRun,
			});
			expect(
				result.applied.find((c) => c.identifier === "function:fn1")
					?.details,
			).toMatchObject({
				envSet: ["DSN", "LOG_LEVEL", "TOKEN"],
				envUnset: [],
				configSet: ["REGION"],
				configUnset: ["FLAG"],
			});
			const serialized = JSON.stringify(result);
			expect(serialized).not.toContain("secret-token");
			expect(serialized).not.toContain("config-region");
		});
	});

	describe("rewriteFunctionEnvError", () => {
		const deploy = {
			slug: "fn1",
			branchName: "main",
			configKeys: ["REGION", "FLAG"],
		};

		test("a secret declared as config gets the two-deploy fix", () => {
			const err = rewriteFunctionEnvError(
				new PlatformError(ErrorCode.Conflict, "generic 409", {
					details: {
						status: 409,
						neonCode: "secret_reclassified",
						neonMessage:
							'secret cannot be reclassified as config: "REGION"',
						requestId: "req-409",
					},
				}),
				deploy,
			);
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return;
			expect(err.code).toBe(ErrorCode.Conflict);
			expect(err.message).toBe(
				'Function "fn1" declares a variable with type: "config" in neon.ts that is a secret on branch main. A secret becomes config over two deploys: deploy once with that variable declared as { value: undefined, required: false } without type, which removes the secret, then restore its original declaration with type: "config" and deploy again. (HTTP 409; Neon API said: "secret cannot be reclassified as config: "REGION""; request id req-409)',
			);
			expect(err.details.neonCode).toBe("secret_reclassified");
		});

		test("the two-deploy fix names the variable when only one is declared as config", () => {
			const err = rewriteFunctionEnvError(
				new PlatformError(ErrorCode.Conflict, "generic 409", {
					details: { status: 409, neonCode: "secret_reclassified" },
				}),
				{ ...deploy, configKeys: ["TOKEN"] },
			);
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return;
			expect(err.message).toBe(
				'Function "fn1" declares TOKEN with type: "config" in neon.ts that is a secret on branch main. A secret becomes config over two deploys: deploy once with TOKEN declared as { value: undefined, required: false } without type, which removes the secret, then restore its original declaration with type: "config" and deploy again. (HTTP 409)',
			);
		});

		test("a project without config variables names the config keys to change", () => {
			const err = rewriteFunctionEnvError(
				new PlatformError(ErrorCode.ServerError, "generic 400", {
					details: {
						status: 400,
						neonCode: "function_config_variables_unavailable",
					},
				}),
				deploy,
			);
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return;
			expect(err.message).toBe(
				'Config variables aren\'t available for this project yet. Function "fn1" declares REGION, FLAG with type: "config" in neon.ts; remove type: "config" to deploy them as secrets. (HTTP 400)',
			);
		});

		test("other errors pass through unchanged", () => {
			const original = new PlatformError(ErrorCode.ServerError, "boom", {
				details: { status: 400, neonCode: "invalid_runtime" },
			});
			expect(rewriteFunctionEnvError(original, deploy)).toBe(original);
		});
	});

	test("re-deploys an existing function as an update, without duplicating it", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-existing",
			slug: "fn1",
			name: "Hello World",
			invocationUrl: "https://x/functions/fn1",
		});
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello World", source: fnSource } },
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		// A single deploy ships the new code; the function is not recreated.
		expect(
			api.history.filter((h) => h.method === "deployBranchFunction"),
		).toHaveLength(1);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					action: "update",
					identifier: "function:fn1",
				}),
			]),
		);
		// Still exactly one function on the branch (no duplicate created).
		const functions = await api.listBranchFunctions(projectId, "br-main");
		expect(functions.map((f) => f.slug)).toEqual(["fn1"]);
		const change = result.applied.find(
			(c) => c.identifier === "function:fn1",
		);
		expect(change?.details).not.toHaveProperty("changes");
	});

	describe("function reconciliation", () => {
		function setup() {
			const dir = mkdtempSync(join(fnTmpDir, "deploy-"));
			const source = join(dir, "entry.ts");
			const dependency = join(dir, "message.ts");
			writeFileSync(
				source,
				`import message from "./message"; export default () => new Response(message);`,
			);
			writeFileSync(dependency, `export default "one";`);
			const options = {
				...seededFake(),
				branchId: "br-main",
				functionCacheDir: join(dir, "cache"),
			};
			const policy = (name = "Report", mode = "compact") =>
				defineConfig({
					functions: {
						report: { name, source, env: { MODE: mode } },
						ping: { name: "Ping", source: fnSource },
					},
				});
			return { options, policy, dependency };
		}

		test("only deploys changed imports, env or names and converges after each apply", async () => {
			const { options, policy, dependency } = setup();
			const { api, projectId, branchId } = options;
			const versions = async () =>
				(await api.listBranchFunctions(projectId, branchId)).map(
					(fn) => fn.activeDeploymentId,
				);
			await apply(policy(), options);
			expect(await versions()).toEqual([1, 1]);
			expect(
				(await plan(policy(), options)).applied.filter(
					(c) => c.action !== "noop",
				),
			).toEqual([]);
			await apply(policy(), options);
			expect(await versions()).toEqual([1, 1]);

			writeFileSync(dependency, `export default "two";`);
			let version = 1;
			for (const config of [
				policy(),
				policy("Summary"),
				policy("Summary", "full"),
			]) {
				const changes = (await plan(config, options)).applied.filter(
					(c) => c.action !== "noop",
				);
				expect(changes.map((c) => c.identifier)).toEqual([
					"function:report",
				]);
				expect(await versions()).toEqual([version, 1]);
				await apply(config, options);
				version++;
				expect(await versions()).toEqual([version, 1]);
				expect(
					(await plan(config, options)).applied.filter(
						(c) => c.action !== "noop",
					),
				).toEqual([]);
			}
			await apply(policy("Summary", "full"), {
				api,
				projectId,
				branchId,
			});
			expect(
				(await plan(policy("Summary", "full"), options)).applied.filter(
					(c) => c.action === "update",
				),
			).toHaveLength(2);
		}, 30_000);

		test("compares file maps independent of order but respects path and content boundaries", async () => {
			const { options } = setup();
			const config = defineConfig({
				functions: { ping: { name: "Ping", source: fnSource } },
			});
			const entry = Buffer.from("export default {}");
			const first = { "index.mjs": entry, a: Buffer.from("bc") };
			const reordered = { a: Buffer.from("bc"), "index.mjs": entry };
			const changed = { ab: Buffer.from("c"), "index.mjs": entry };
			const bundleFunction = async () => files;
			let files: Record<string, Uint8Array> = first;
			const opts = { ...options, bundleFunction };
			await apply(config, opts);
			files = reordered;
			for (const run of [plan, apply]) {
				expect(
					(await run(config, opts)).applied.every(
						(c) => c.action === "noop",
					),
				).toBe(true);
			}
			files = changed;
			for (const run of [plan, apply]) {
				expect((await run(config, opts)).applied).toContainEqual(
					expect.objectContaining({
						identifier: "function:ping",
						action: "update",
					}),
				);
			}
		});

		test("deploys unchanged functions again when a service that injects variables changes", async () => {
			const { options } = setup();
			const functions = { ping: { name: "Ping", source: fnSource } };
			await apply(defineConfig({ functions }), options);
			for (const config of [
				defineConfig({ functions, auth: true }),
				defineConfig({ functions, auth: true, dataApi: true }),
				defineConfig({ functions, auth: true, dataApi: false }),
				defineConfig({ functions, preview: { realtime: true } }),
				defineConfig({ functions, preview: { realtime: false } }),
			]) {
				const deploy = { ...options, updateExisting: true };
				for (const run of [plan, apply]) {
					expect((await run(config, deploy)).applied).toContainEqual(
						expect.objectContaining({
							identifier: "function:ping",
							action: "update",
						}),
					);
				}
				expect(
					(await plan(config, options)).applied.every(
						(change) => change.action === "noop",
					),
				).toBe(true);
			}
		});

		test.each([
			[
				"enabled Auth",
				{ auth: true },
				(base: Config) => defineConfig({ ...base, auth: true }),
			],
			[
				"disabled the Data API",
				{ dataApi: false },
				(base: Config) => defineConfig({ ...base, dataApi: false }),
			],
			[
				"enabled Realtime",
				{ realtime: true },
				(base: Config) =>
					defineConfig({ ...base, preview: { realtime: true } }),
			],
		])("uploads on the retry when a deploy %s and then failed to bundle", async (_, enabled, withService) => {
			const { options, policy, dependency } = setup();
			const { api, projectId, branchId } = options;
			await api.enableProjectBranchDataApi(projectId, branchId, "neondb");
			await apply(policy(), options);
			const config = withService(policy());
			writeFileSync(dependency, "export default (");
			await expect(
				apply(config, { ...options, updateExisting: true }),
			).rejects.toThrow(/Failed to bundle/);
			expect({
				auth: (await api.getNeonAuth(projectId, branchId)) !== null,
				dataApi:
					(await api.getNeonDataApi(
						projectId,
						branchId,
						"neondb",
					)) !== null,
				realtime:
					(await api.getProjectBranchRealtime(
						projectId,
						branchId,
					)) !== null,
			}).toMatchObject(enabled);

			writeFileSync(dependency, `export default "one";`);
			for (const run of [plan, apply]) {
				expect(
					(await run(config, options)).applied.filter(
						(change) => change.action !== "noop",
					),
				).toMatchObject([
					{ identifier: "function:report", action: "update" },
					{ identifier: "function:ping", action: "update" },
				]);
			}
		});

		test("uploads on the retry when a deploy restored the Data API and then failed to bundle", async () => {
			const { options, policy, dependency } = setup();
			const { api, projectId, branchId } = options;
			const config = defineConfig({
				...policy(),
				auth: true,
				dataApi: true,
			});
			await apply(config, options);
			await api.deleteProjectBranchDataApi(projectId, branchId, "neondb");
			writeFileSync(dependency, "export default (");
			await expect(apply(config, options)).rejects.toThrow(
				/Failed to bundle/,
			);
			expect(
				await api.getNeonDataApi(projectId, branchId, "neondb"),
			).not.toBeNull();

			writeFileSync(dependency, `export default "one";`);
			expect(
				(await plan(config, options)).applied.filter(
					(change) => change.action !== "noop",
				),
			).toMatchObject([
				{ identifier: "function:report", action: "update" },
				{ identifier: "function:ping", action: "update" },
			]);
		});

		test.each([
			"while the function was missing from neon.ts",
			"from another machine",
		])("uploads after Auth was enabled %s", async (how) => {
			const { options } = setup();
			const functions = { ping: { name: "Ping", source: fnSource } };
			await apply(defineConfig({ functions }), options);
			await apply(
				defineConfig({ auth: true }),
				how === "from another machine"
					? {
							...options,
							functionCacheDir: join(
								options.functionCacheDir,
								"other",
							),
						}
					: options,
			);
			for (const run of [plan, apply]) {
				expect(
					(
						await run(
							defineConfig({ functions, auth: true }),
							options,
						)
					).applied,
				).toContainEqual(
					expect.objectContaining({
						identifier: "function:ping",
						action: "update",
					}),
				);
			}
		});

		test("changes nothing when the hook replaced a function with one of another runtime", async () => {
			const { options, policy } = setup();
			const { api, projectId, branchId } = options;
			await apply(policy(), options);
			await expect(
				apply(defineConfig({ ...policy(), auth: true }), {
					...options,
					beforeMutations: async () => {
						const fn = await api.getBranchFunction(
							projectId,
							branchId,
							"ping",
						);
						await api.deleteBranchFunction(
							projectId,
							branchId,
							"ping",
						);
						api.seedFunction(projectId, branchId, {
							...fn,
							runtime: "python314",
						});
					},
				}),
			).rejects.toBeInstanceOf(PushConflictError);
			expect(await api.getNeonAuth(projectId, branchId)).toBeNull();
		});

		test("deploys a prebuilt file again when only its executable bit changes", async () => {
			const { options } = setup();
			const source = join(options.functionCacheDir, "..", "dist");
			const tool = join(source, "tool");
			mkdirSync(source);
			writeFileSync(join(source, "index.mjs"), "export default {}");
			writeFileSync(tool, "#!/bin/sh\n", { mode: 0o644 });
			const config = defineConfig({
				functions: { app: { name: "App", source, bundler: "none" } },
			});
			await apply(config, options);
			chmodSync(tool, 0o755);
			for (const run of [plan, apply]) {
				expect((await run(config, options)).applied).toContainEqual(
					expect.objectContaining({
						identifier: "function:app",
						action: "update",
					}),
				);
			}
			// The archive holds 0o755 for any executable file, so this chmod changes nothing in it.
			chmodSync(tool, 0o700);
			expect(
				(await plan(config, options)).applied.every(
					(change) => change.action === "noop",
				),
			).toBe(true);
		});

		test("compares injected ZIPs by their bytes and uploads them unchanged", async () => {
			const { options } = setup();
			const config = defineConfig({
				functions: { ping: { name: "Ping", source: fnSource } },
			});
			const zip = zipSync({
				"index.mjs": Buffer.from("export default {}"),
			});
			const opts = { ...options, bundleFunction: async () => zip };
			await apply(config, opts);
			for (const run of [plan, apply]) {
				expect(
					(await run(config, opts)).applied.every(
						(c) => c.action === "noop",
					),
				).toBe(true);
			}
			const uploads = options.api.history.filter(
				(event) => event.method === "deployBranchFunction",
			);
			expect(uploads).toHaveLength(1);
			expect(uploads[0].args[3]).toMatchObject({ bundle: zip });
		});

		test("keeps an update when a newer build is pending or failed", async () => {
			const { options, policy } = setup();
			const { projectId, branchId } = options;
			await apply(policy(), options);
			const functions = await options.api.listBranchFunctions(
				projectId,
				branchId,
			);
			const { api } = seededFake();
			for (const fn of functions) {
				api.seedFunction(projectId, branchId, {
					...fn,
					currentDeployment: {
						id: 2,
						status: fn.slug === "report" ? "pending" : "failed",
					},
				});
			}
			const result = await plan(policy(), { ...options, api });
			expect(
				result.applied.filter((c) => c.action === "update"),
			).toHaveLength(2);
		});

		test("remembers the branch after an inline build without running it in a plan", async () => {
			const { options } = setup();
			let builds = 0;
			const config = defineConfig({
				functions: {
					app: {
						name: "App",
						source: fnSource,
						bundler: async () => {
							builds++;
							return {
								"index.mjs": new TextEncoder().encode(
									"export default () => new Response()",
								),
							};
						},
					},
				},
			});
			await apply(config, options);
			await plan(config, options);
			expect(builds).toBe(1);
			expect(
				(await plan(defineConfig({}), options)).warnings.join("\n"),
			).toContain("neon functions delete app ");
		});

		test.each([
			"stale",
			"empty",
		])("plans an upload with %s output until deploy.before rebuilds it", async (state) => {
			const { options } = setup();
			const source = join(options.functionCacheDir, "dist");
			const entry = join(source, "index.mjs");
			let input = "one";
			let builds = 0;
			const build = () => {
				builds++;
				mkdirSync(source, { recursive: true });
				writeFileSync(
					entry,
					`export default () => new Response("${input}")`,
				);
			};
			const config = defineConfig({
				functions: { app: { name: "App", source, bundler: "none" } },
				experimental: { hooks: { deploy: { before: build } } },
			});
			const deploy = () =>
				apply(config, { ...options, beforeMutations: build });
			await deploy();
			input = "two";
			if (state === "empty") rmSync(entry);
			expect((await plan(config, options)).applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:app",
					action: "update",
				}),
			);
			expect(builds).toBe(1);
			expect((await deploy()).applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:app",
					action: "update",
				}),
			);
			expect(
				(await deploy()).applied.every(
					(change) => change.action === "noop",
				),
			).toBe(true);
			expect(builds).toBe(3);
		});

		test("plans a missing prebuilt directory before the deploy hook regenerates it", async () => {
			const { options } = setup();
			const source = join(options.functionCacheDir, "output");
			const build = () => {
				mkdirSync(source, { recursive: true });
				writeFileSync(
					join(source, "index.mjs"),
					"export default () => new Response()",
				);
			};
			const config = defineConfig({
				functions: { app: { name: "App", source, bundler: "none" } },
				experimental: { hooks: { deploy: { before: build } } },
			});
			await apply(config, { ...options, beforeMutations: build });
			rmSync(source, { recursive: true });
			const result = await plan(config, options);
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:app",
					action: "update",
				}),
			);
			await expect(apply(config, options)).rejects.toThrow(
				/does not exist/,
			);
			const applied = await apply(config, {
				...options,
				beforeMutations: build,
			});
			expect(applied.applied.every((c) => c.action === "noop")).toBe(
				true,
			);
		});

		test("with a deploy hook, plan proposes an upload for stale output without running the hook", async () => {
			const { options } = setup();
			const source = join(options.functionCacheDir, "output");
			let text = "one";
			let builds = 0;
			const build = () => {
				builds += 1;
				mkdirSync(source, { recursive: true });
				writeFileSync(
					join(source, "index.mjs"),
					`export default () => new Response(${JSON.stringify(text)});`,
				);
			};
			const config = defineConfig({
				functions: { app: { name: "App", source, bundler: "none" } },
				experimental: { hooks: { deploy: { before: build } } },
			});
			await apply(config, { ...options, beforeMutations: build });
			expect(builds).toBe(1);

			// The hook's input changed but the old output is still on disk.
			text = "two";
			const planned = await plan(config, options);
			expect(planned.applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:app",
					action: "update",
				}),
			);
			expect(builds).toBe(1);

			const applied = await apply(config, {
				...options,
				beforeMutations: build,
			});
			expect(builds).toBe(2);
			expect(applied.applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:app",
					action: "update",
				}),
			);
			// Identical output after the hook still skips the upload.
			const again = await apply(config, {
				...options,
				beforeMutations: build,
			});
			expect(builds).toBe(3);
			expect(again.applied.every((c) => c.action === "noop")).toBe(true);
		});

		test("restores a deleted function and a same-version replacement after the hook", async () => {
			const { options, policy } = setup();
			const { api, projectId, branchId } = options;
			await apply(policy(), options);
			const result = await apply(policy(), {
				...options,
				beforeMutations: async () => {
					const ping = await api.getBranchFunction(
						projectId,
						branchId,
						"ping",
					);
					await api.deleteBranchFunction(
						projectId,
						branchId,
						"report",
					);
					await api.deleteBranchFunction(projectId, branchId, "ping");
					api.seedFunction(projectId, branchId, {
						...ping,
						id: "replacement",
					});
				},
			});
			expect(result.applied.slice(1)).toMatchObject([
				{ identifier: "function:report", action: "create" },
				{ identifier: "function:ping", action: "update" },
			]);
			expect(
				await api.getBranchFunction(projectId, branchId, "report"),
			).toMatchObject({ name: "Report" });
			expect(
				await api.getBranchFunction(projectId, branchId, "ping"),
			).toMatchObject({ id: "replacement", activeDeploymentId: 2 });
			expect(
				(await plan(policy(), options)).applied.every(
					(c) => c.action === "noop",
				),
			).toBe(true);
		});

		test.each([
			"deletion",
			"redeploy",
			"rename",
			"replacement",
			"recreation",
			"pending build",
		])("rejects a stale cache hit after %s during an earlier build", async (change) => {
			const { options } = setup();
			const { api, projectId, branchId } = options;
			const app = { name: "App", source: fnSource };
			await apply(defineConfig({ functions: { app } }), options);
			const first = {
				name: "First",
				source: fnSource,
				customDomains: ["first.example.com"],
				bundler: async () => {
					const fn = await api.getBranchFunction(
						projectId,
						branchId,
						"app",
					);
					if (change === "redeploy") {
						await api.deployBranchFunction(
							projectId,
							branchId,
							"app",
							{
								bundle: zipSync({
									"index.mjs":
										Buffer.from("export default {}"),
								}),
								runtime: "nodejs24",
								environment: {},
							},
						);
					} else if (change === "rename") {
						await api.updateBranchFunction(
							projectId,
							branchId,
							"app",
							{ name: "Other" },
						);
					} else {
						await api.deleteBranchFunction(
							projectId,
							branchId,
							"app",
						);
						if (change === "replacement")
							api.seedFunction(projectId, branchId, {
								...fn,
								id: "replacement",
							});
						if (change === "recreation") {
							await api.deployBranchFunction(
								projectId,
								branchId,
								"app",
								{
									bundle: zipSync({
										"index.mjs":
											Buffer.from("export default {}"),
									}),
									runtime: "nodejs24",
									environment: {},
								},
							);
							await api.updateBranchFunction(
								projectId,
								branchId,
								"app",
								{ name: "App" },
							);
						}
						if (change === "pending build")
							api.seedFunction(projectId, branchId, {
								...fn,
								currentDeployment: { id: 2, status: "pending" },
							});
					}
					return { "index.mjs": Buffer.from("export default {}") };
				},
			};
			await expect(
				apply(
					defineConfig({
						functions: { first, app },
						triggers: {
							nightly: {
								type: "schedule",
								function: "app",
								cron: "0 0 * * *",
							},
						},
					}),
					options,
				),
			).rejects.toMatchObject({
				code: ErrorCode.Conflict,
				message: expect.stringContaining('"app"'),
			});
			expect(
				api.history.filter((call) => /Trigger/.test(call.method)),
			).not.toContainEqual(
				expect.objectContaining({
					method: expect.stringMatching(/^create/),
				}),
			);
		});

		test("deploys again when someone else deleted and redeployed the function under the same name", async () => {
			const { options, policy, dependency } = setup();
			const { api, projectId, branchId } = options;
			const deployed = () =>
				api.getBranchFunction(projectId, branchId, "report");
			await apply(policy(), options);
			const mine = await deployed();

			await api.deleteBranchFunction(projectId, branchId, "report");
			writeFileSync(dependency, `export default "teammate";`);
			await apply(policy(), {
				...options,
				functionCacheDir: join(options.functionCacheDir, "teammate"),
			});
			expect(await deployed()).toMatchObject({
				id: mine.id,
				name: mine.name,
				activeDeploymentId: mine.activeDeploymentId,
			});

			writeFileSync(dependency, `export default "one";`);
			for (const run of [plan, apply]) {
				expect((await run(policy(), options)).applied).toContainEqual(
					expect.objectContaining({
						identifier: "function:report",
						action: "update",
					}),
				);
			}
		});

		test("creates no trigger on a function that was replaced after its domain was registered", async () => {
			const { options } = setup();
			const { api, projectId, branchId } = options;
			const app = {
				name: "App",
				source: fnSource,
				customDomains: ["app.example.com"],
			};
			await apply(
				defineConfig({
					functions: { app: { ...app, customDomains: [] } },
				}),
				options,
			);
			const later = {
				name: "Later",
				source: fnSource,
				bundler: async () => {
					await api.deployBranchFunction(projectId, branchId, "app", {
						bundle: zipSync({
							"index.mjs": Buffer.from("export default {}"),
						}),
						runtime: "nodejs24",
						environment: {},
					});
					return { "index.mjs": Buffer.from("export default {}") };
				},
			};
			await expect(
				apply(
					defineConfig({
						functions: { app, later },
						triggers: {
							nightly: {
								type: "schedule",
								function: "app",
								cron: "0 0 * * *",
							},
						},
					}),
					options,
				),
			).rejects.toMatchObject({ code: ErrorCode.Conflict });
			const methods = api.history.map((call) => call.method);
			expect(methods).toContain("registerBranchCustomDomain");
			expect(methods).not.toContain("createBranchTrigger");
		});

		test("does not mistake a branch named like a function for a skipped function", async () => {
			const { options } = setup();
			const { api, projectId } = seededFake({
				branches: [
					{ id: "br-odd", name: "function:api", isDefault: true },
				],
			});
			const result = await apply(defineConfig({}), {
				...options,
				api,
				projectId,
				branchId: "br-odd",
			});
			expect(result.applied).toEqual([
				{ kind: "branch", action: "noop", identifier: "function:api" },
			]);
		});

		test("remembers the branch when the name of the uploaded function can't be set", async () => {
			const { options, policy } = setup();
			options.api.updateBranchFunction = async () => {
				throw new Error("name service is down");
			};
			await expect(apply(policy(), options)).rejects.toThrow(
				/name service is down/,
			);
			expect(
				(await plan(defineConfig({}), options)).warnings.join("\n"),
			).toContain("neon functions delete report ");
		});

		test("does not cache an upload when the slug is recreated before its name is set", async () => {
			const { options, policy } = setup();
			const { api } = options;
			const rename = api.updateBranchFunction.bind(api);
			let recreated = false;
			api.updateBranchFunction = async (
				projectId,
				branchId,
				slug,
				input,
			) => {
				if (!recreated) {
					// Between the upload and the name update, another deploy deletes this
					// slug and recreates it with different code. The recreated function is at
					// version 1 too, so the version alone cannot tell the uploads apart.
					recreated = true;
					await api.deleteBranchFunction(projectId, branchId, slug);
					await api.deployBranchFunction(projectId, branchId, slug, {
						bundle: zipSync({
							"index.mjs": Buffer.from("export default 'other'"),
						}),
						runtime: "nodejs24",
						environment: {},
					});
				}
				return rename(projectId, branchId, slug, input);
			};
			const result = await apply(policy(), options);
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:report",
					action: "create",
				}),
			);
			const after = await plan(policy(), options);
			expect(after.applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:report",
					action: "update",
				}),
			);
		});

		test("plans Python without building and uploads on every apply", async () => {
			const { api, projectId } = seededFake();
			const dir = mkdtempSync(join(fnTmpDir, "py-"));
			const zip = zipSync({ "main.py": Buffer.from("app = None") });
			const policy = defineConfig({
				functions: {
					api: {
						name: "API",
						source: dir,
						runtime: "python314",
						entrypoint: "main:app",
					},
				},
			});
			let builds = 0;
			const options = {
				api,
				projectId,
				branchId: "br-main",
				functionCacheDir: join(dir, "cache"),
				bundleFunction: async () => {
					builds++;
					return zip;
				},
			};
			await apply(policy, options);
			expect(builds).toBe(1);
			const update = expect.objectContaining({
				identifier: "function:api",
				action: "update",
			});
			expect((await plan(policy, options)).applied).toContainEqual(
				update,
			);
			expect(builds).toBe(1);
			expect((await apply(policy, options)).applied).toContainEqual(
				update,
			);
			expect(
				api.history.filter((h) => h.method === "deployBranchFunction"),
			).toHaveLength(2);
			expect(
				(await plan(defineConfig({}), options)).warnings,
			).toContainEqual(
				expect.stringContaining(
					'Function "api" is on this branch but missing from neon.ts',
				),
			);
		});

		test("changing a variable's type with the same value reaches the deployment API", async () => {
			const { options } = setup();
			const { api } = options;
			const declared = (config: boolean) =>
				defineConfig({
					functions: {
						app: {
							name: "App",
							source: fnSource,
							env: {
								MODE: {
									value: "compact",
									required: true,
									...(config
										? { type: "config" as const }
										: {}),
								},
							},
						},
					},
				});
			const uploads = () =>
				api.history.filter((h) => h.method === "deployBranchFunction");
			const config = declared(true);
			const secret = declared(false);
			await apply(config, options);
			expect(uploads()[0].args[3]).toMatchObject({
				config: { MODE: "compact" },
				environment: {},
			});
			const update = expect.objectContaining({
				identifier: "function:app",
				action: "update",
			});
			expect((await plan(secret, options)).applied).toContainEqual(
				update,
			);
			expect((await apply(secret, options)).applied).toContainEqual(
				update,
			);
			expect(uploads()).toHaveLength(2);
			expect(uploads()[1].args[3]).toMatchObject({
				environment: { MODE: "compact" },
			});
			expect(uploads()[1].args[3]).not.toHaveProperty("config");
			const unchanged = expect.objectContaining({
				identifier: "function:app",
				action: "noop",
			});
			expect((await plan(secret, options)).applied).toContainEqual(
				unchanged,
			);
			await expect(apply(config, options)).rejects.toMatchObject({
				details: { status: 409, neonCode: "secret_reclassified" },
			});
			expect(uploads()[2].args[3]).toMatchObject({
				config: { MODE: "compact" },
			});
			expect((await plan(secret, options)).applied).toContainEqual(
				unchanged,
			);
		});

		test("checks all skipped functions and gets new URLs in one final listing", async () => {
			const { options, policy } = setup();
			const { api } = options;
			const config = policy();
			await apply(config, options);
			const start = api.history.length;
			const result = await apply(
				defineConfig({
					functions: {
						...config.functions,
						third: { name: "Third", source: fnSource },
					},
				}),
				{ ...options, waitForFunctionBuilds: false },
			);
			expect(result.applied.slice(1)).toMatchObject([
				{ action: "noop" },
				{ action: "noop" },
				{
					action: "create",
					details: {
						invocationUrl: expect.stringContaining("/third"),
					},
				},
			]);
			expect(
				api.history
					.slice(start)
					.filter((event) => event.method === "listBranchFunctions"),
			).toHaveLength(2);
		});

		test("rechecks names and build status after confirmation", async () => {
			const { options, policy } = setup();
			const { api, projectId, branchId } = options;
			await apply(policy(), options);
			await api.updateBranch(projectId, branchId, { protected: true });
			const result = await apply(policy(), {
				...options,
				confirm: async () => {
					await api.updateBranchFunction(
						projectId,
						branchId,
						"report",
						{ name: "Other" },
					);
					const ping = await api.getBranchFunction(
						projectId,
						branchId,
						"ping",
					);
					await api.deleteBranchFunction(projectId, branchId, "ping");
					api.seedFunction(projectId, branchId, {
						...ping,
						currentDeployment: { id: 2, status: "pending" },
					});
					return true;
				},
			});
			expect(result.applied.slice(1)).toMatchObject([
				{
					identifier: "function:report",
					action: "update",
					details: {
						changes: [{ current: "Other", desired: "Report" }],
					},
				},
				{ identifier: "function:ping", action: "update" },
			]);
			expect(
				(await api.getBranchFunction(projectId, branchId, "report"))
					.name,
			).toBe("Report");
		});

		test.each([
			"empty directory",
			"unresolved import",
		])("keeps the plan when a cached bundle fails: %s", async (failure) => {
			const { options } = setup();
			const source = mkdtempSync(join(fnTmpDir, "dist-"));
			const entry = join(source, "index.mjs");
			writeFileSync(entry, "export default () => new Response()");
			const functions = {
				app: {
					name: "App",
					source,
					bundler:
						failure === "empty directory"
							? ("none" as const)
							: ("esbuild" as const),
				},
			};
			await apply(defineConfig({ functions }), options);
			if (failure === "empty directory") rmSync(entry);
			else writeFileSync(entry, 'import "./missing.js";');
			const config = defineConfig({
				functions: {
					...functions,
					ping: { name: "Ping", source: fnSource },
				},
			});
			const result = await plan(config, options);
			const cause =
				failure === "empty directory"
					? /no entry module/
					: /Could not resolve.*missing/;
			expect(result.warnings).toEqual([expect.stringMatching(cause)]);
			expect(result.applied.slice(1)).toMatchObject([
				{ identifier: "function:app", action: "update" },
				{ identifier: "function:ping", action: "create" },
			]);
			await expect(apply(config, options)).rejects.toThrow(cause);
		});

		test("bounds parallel comparisons, orders warnings and changes, and applies serially", async () => {
			const { options } = setup();
			const slugs = ["one", "two", "three", "four", "five", "six"];
			const config = defineConfig({
				functions: Object.fromEntries(
					slugs.map((slug) => [
						slug,
						{ name: slug, source: fnSource },
					]),
				),
			});
			let active = 0;
			let peak = 0;
			let comparing = false;
			const bundleFunction: FunctionBundler = async ({ slug }) => {
				peak = Math.max(peak, ++active);
				try {
					await new Promise((resolve) =>
						setTimeout(resolve, slug === "one" ? 40 : 10),
					);
					if (comparing && slug !== "three")
						throw new Error(`failed: ${slug}`);
					return { "index.mjs": Buffer.from("export default {}") };
				} finally {
					active--;
				}
			};
			const opts = { ...options, bundleFunction };
			await apply(config, opts);
			expect(peak).toBe(1);
			comparing = true;
			const result = await plan(config, opts);
			expect(peak).toBeGreaterThan(1);
			expect(peak).toBeLessThanOrEqual(4);
			expect(result.applied.slice(1)).toMatchObject(
				slugs.map((slug) => ({
					identifier: `function:${slug}`,
					action: slug === "three" ? "noop" : "update",
				})),
			);
			expect(result.warnings).toEqual(
				slugs
					.filter((slug) => slug !== "three")
					.map((slug) => expect.stringContaining(`failed: ${slug}`)),
			);
		});

		test.each([
			"cache",
			"functions",
			"preview",
		])("allows compute changes when optional %s discovery fails", async (discovery) => {
			const { options } = setup();
			const { api, projectId, branchId } = options;
			const functions = { ping: { name: "Ping", source: fnSource } };
			if (discovery === "cache") {
				await apply(defineConfig({ functions }), options);
				await api.deleteBranchFunction(projectId, branchId, "ping");
			}
			const unavailable = new FakeNeonApi();
			api.listBranchFunctions =
				unavailable.listBranchFunctions.bind(unavailable);
			const compute = defineConfig({
				...(discovery === "functions" ? { functions: {} } : {}),
				...(discovery === "preview"
					? { preview: { functions: {} } }
					: {}),
				branch: () => ({
					postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
				}),
			});
			for (const run of [plan, apply]) {
				const result = await run(compute, {
					...options,
					updateExisting: true,
				});
				expect(result.warnings).toEqual([
					expect.stringMatching(/undeclared functions.*not found/),
				]);
				expect(result.applied).toContainEqual(
					expect.objectContaining({
						action: "update",
						details: expect.objectContaining({
							field: "computeSettings",
						}),
					}),
				);
				for (const config of [
					defineConfig({ functions }),
					defineConfig({ preview: { functions } }),
				]) {
					await expect(run(config, options)).rejects.toThrow(
						/not found/,
					);
				}
			}
		});

		test("lists undeclared functions without deleting them, including the last one", async () => {
			const { options, policy } = setup();
			await apply(policy(), options);
			const { api, projectId, branchId } = options;
			const uncached = { api, projectId, branchId };
			for (const [config, opts] of [
				[
					defineConfig({
						functions: { ping: { name: "Ping", source: fnSource } },
					}),
					options,
				],
				[defineConfig({ functions: {} }), uncached],
				[defineConfig({ preview: { functions: {} } }), uncached],
				[defineConfig({}), options],
			] as const) {
				for (const run of [plan, apply]) {
					const result = await run(config, opts);
					expect(result.warnings.join("\n")).toContain(
						`Another app may own it. If you no longer need it, delete it with: neon functions delete report --project-id ${options.projectId} --branch ${options.branchId}`,
					);
					expect(
						result.applied.filter((c) => c.action !== "noop"),
					).toEqual([]);
				}
			}
			expect(
				await options.api.listBranchFunctions(
					options.projectId,
					options.branchId,
				),
			).toHaveLength(2);
		});
	});

	describe("function display name", () => {
		const named = (name: string) =>
			defineConfig({ functions: { fn1: { name, source: fnSource } } });
		const noBundle = async () => new Uint8Array([1]);

		test("a new function gets the name declared in neon.ts after its first deploy", async () => {
			const { api, projectId } = seededFake();
			const result = await pushConfig(named("Hello World"), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});

			const writes = api.history
				.map((h) => h.method)
				.filter((m) => /^(deploy|update)BranchFunction$/.test(m));
			expect(writes).toEqual([
				"deployBranchFunction",
				"updateBranchFunction",
			]);
			expect(
				(await api.getBranchFunction(projectId, "br-main", "fn1")).name,
			).toBe("Hello World");
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					action: "create",
					identifier: "function:fn1",
					details: expect.objectContaining({
						changes: [
							{
								field: "name",
								current: "fn1",
								desired: "Hello World",
							},
						],
					}),
				}),
			);
		});

		test("an existing function whose name differs is renamed", async () => {
			const { api, projectId } = seededFake();
			api.seedFunction(projectId, "br-main", {
				id: "fn-existing",
				slug: "fn1",
				name: "Old name",
				invocationUrl: "https://x/functions/fn1",
			});
			const result = await pushConfig(named("Hello World"), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});

			expect(
				(await api.getBranchFunction(projectId, "br-main", "fn1")).name,
			).toBe("Hello World");
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					action: "update",
					identifier: "function:fn1",
					details: expect.objectContaining({
						changes: [
							{
								field: "name",
								current: "Old name",
								desired: "Hello World",
							},
						],
					}),
				}),
			);
		});

		test("a function inherited from the parent branch keeps its name after the branch's first deploy", async () => {
			const { api, projectId } = seededFake();
			api.seedFunction(
				projectId,
				"br-main",
				{
					id: "fn1",
					slug: "fn1",
					name: "Hello World",
					invocationUrl: "https://x/functions/fn1",
				},
				{ inherited: true },
			);
			const result = await pushConfig(named("Hello World"), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});

			expect(
				(await api.getBranchFunction(projectId, "br-main", "fn1")).name,
			).toBe("Hello World");
			const change = result.applied.find(
				(c) => c.identifier === "function:fn1",
			);
			expect(change?.details).not.toHaveProperty("changes");
		});

		test("dry run reports the rename without calling the API", async () => {
			const { api, projectId } = seededFake();
			const result = await pushConfig(named("Hello World"), {
				api,
				projectId,
				branchId: "br-main",
				dryRun: true,
			});

			expect(
				api.history.some((h) => h.method === "updateBranchFunction"),
			).toBe(false);
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					identifier: "function:fn1",
					details: expect.objectContaining({
						changes: [
							{
								field: "name",
								current: "fn1",
								desired: "Hello World",
							},
						],
					}),
				}),
			);
		});

		test("an adapter without updateBranchFunction still deploys and warns that the name was not applied", async () => {
			const { api, projectId } = seededFake();
			Object.defineProperty(api, "updateBranchFunction", {
				value: undefined,
			});

			const result = await pushConfig(named("Hello World"), {
				api,
				projectId,
				branchId: "br-main",
				bundleFunction: noBundle,
			});

			expect(
				api.history.filter((h) => h.method === "deployBranchFunction"),
			).toHaveLength(1);
			expect(
				(await api.getBranchFunction(projectId, "br-main", "fn1")).name,
			).toBe("fn1");
			expect(result.warnings).toEqual([
				'Function "fn1" keeps the name "fn1": this NeonApi adapter does not implement updateBranchFunction, so the name "Hello World" from neon.ts was not applied.',
			]);
			const change = result.applied.find(
				(c) => c.identifier === "function:fn1",
			);
			expect(change?.details).not.toHaveProperty("changes");
		});
	});

	test("creates a schedule trigger after deploying the function", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			functions: {
				fn1: { name: "Hello World", source: fnSource },
			},
			triggers: {
				hourly: {
					type: "schedule",
					function: "fn1",
					cron: "0 * * * *",
				},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "function:fn1",
					action: "create",
				}),
				expect.objectContaining({
					identifier: "trigger:fn1:hourly",
					action: "create",
				}),
			]),
		);
		const created = api.history.filter(
			(h) => h.method === "createBranchTrigger",
		);
		expect(created).toHaveLength(1);
		expect(created[0].args[2]).toMatchObject({
			type: "schedule",
			name: "hourly",
			functionSlug: "fn1",
			cron: "0 * * * *",
			functionPath: "/",
		});
		expect(created[0].args[2]).not.toHaveProperty("enabled");
		const triggers = await api.listBranchTriggers(projectId, "br-main");
		expect(triggers).toEqual([
			expect.objectContaining({
				type: "schedule",
				name: "hourly",
				functionSlug: "fn1",
				cron: "0 * * * *",
				enabled: true,
			}),
		]);
	});

	test("creates a storage_object_created trigger after deploying the function", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			buckets: { assets: { access: "public_read" } },
			functions: {
				fn1: { name: "Hello World", source: fnSource },
			},
			triggers: {
				"on-upload": {
					type: "storage_object_created",
					function: "fn1",
					bucket: "assets",
					prefix: "logos/",
					functionPath: "/object",
				},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "function:fn1",
					action: "create",
				}),
				expect.objectContaining({
					identifier: "trigger:fn1:on-upload",
					action: "create",
				}),
			]),
		);
		const created = api.history.filter(
			(h) => h.method === "createBranchTrigger",
		);
		expect(created).toHaveLength(1);
		expect(created[0].args[2]).toMatchObject({
			type: "storage_object_created",
			name: "on-upload",
			functionSlug: "fn1",
			bucketName: "assets",
			prefix: "logos/",
			functionPath: "/object",
		});
		expect(created[0].args[2]).not.toHaveProperty("enabled");
		const triggers = await api.listBranchTriggers(projectId, "br-main");
		expect(triggers).toEqual([
			expect.objectContaining({
				type: "storage_object_created",
				name: "on-upload",
				bucketName: "assets",
				prefix: "logos/",
			}),
		]);
	});

	test("updates a schedule trigger when its cron changes", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-existing",
			slug: "fn1",
			name: "Hello World",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedTrigger(projectId, "br-main", {
			triggerId: "trg-hourly",
			type: "schedule",
			name: "hourly",
			functionSlug: "fn1",
			functionPath: "/",
			cron: "0 0 * * *",
			enabled: true,
			inherited: false,
			nextRunAt: "2026-01-02T00:00:00Z",
		});
		const config = defineConfig({
			functions: {
				fn1: { name: "Hello World", source: fnSource },
			},
			triggers: {
				hourly: {
					type: "schedule",
					function: "fn1",
					cron: "0 * * * *",
				},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "trigger:fn1:hourly",
					action: "update",
				}),
			]),
		);
		const updated = api.history.filter(
			(h) => h.method === "updateBranchTrigger",
		);
		expect(updated).toHaveLength(1);
		expect(updated[0].args[2]).toBe("trg-hourly");
		expect(updated[0].args[3]).toMatchObject({
			type: "schedule",
			cron: "0 * * * *",
			functionPath: "/",
		});
		expect(updated[0].args[3]).not.toHaveProperty("enabled");
		expect(
			result.applied.find((c) => c.identifier === "trigger:fn1:hourly")
				?.details?.changes,
		).toEqual([
			{ field: "cron", current: "0 0 * * *", desired: "0 * * * *" },
		]);
		const triggers = await api.listBranchTriggers(projectId, "br-main");
		expect(triggers[0]).toMatchObject({
			type: "schedule",
			cron: "0 * * * *",
		});
	});

	test("keeps a disabled trigger disabled when neon.ts omits enabled", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-existing",
			slug: "fn1",
			name: "Hello World",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedTrigger(projectId, "br-main", {
			triggerId: "trg-hourly",
			type: "schedule",
			name: "hourly",
			functionSlug: "fn1",
			functionPath: "/",
			cron: "0 0 * * *",
			enabled: false,
			inherited: false,
			nextRunAt: null,
		});
		const config = defineConfig({
			functions: { fn1: { name: "Hello World", source: fnSource } },
			triggers: {
				hourly: {
					type: "schedule",
					function: "fn1",
					cron: "0 * * * *",
				},
			},
		});

		await pushConfig(config, { api, projectId, branchId: "br-main" });

		const triggers = await api.listBranchTriggers(projectId, "br-main");
		expect(triggers[0]).toMatchObject({
			cron: "0 * * * *",
			enabled: false,
		});
	});

	test("re-enables a disabled trigger when neon.ts sets enabled: true", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-existing",
			slug: "fn1",
			name: "Hello World",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedTrigger(projectId, "br-main", {
			triggerId: "trg-hourly",
			type: "schedule",
			name: "hourly",
			functionSlug: "fn1",
			functionPath: "/",
			cron: "0 * * * *",
			enabled: false,
			inherited: false,
			nextRunAt: null,
		});
		const config = defineConfig({
			functions: { fn1: { name: "Hello World", source: fnSource } },
			triggers: {
				hourly: {
					type: "schedule",
					function: "fn1",
					cron: "0 * * * *",
					enabled: true,
				},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(
			result.applied.find((c) => c.identifier === "trigger:fn1:hourly")
				?.details?.changes,
		).toEqual([{ field: "enabled", current: false, desired: true }]);
		const triggers = await api.listBranchTriggers(projectId, "br-main");
		expect(triggers[0]).toMatchObject({ enabled: true });
	});

	describe("function builds", () => {
		const helloConfig = () =>
			defineConfig({
				functions: { fn1: { name: "Hello World", source: fnSource } },
			});

		test("resolves only after the submitted deployment finishes building", async () => {
			const { api, projectId } = seededFake();
			let reads = 0;
			const originalGet = api.getBranchFunction.bind(api);
			api.getBranchFunction = async (projectId, branchId, slug) => {
				const fn = await originalGet(projectId, branchId, slug);
				reads += 1;
				const status =
					reads === 1
						? "pending"
						: reads === 2
							? "building"
							: "completed";
				return { ...fn, currentDeployment: { id: 1, status } };
			};

			const result = await withFastFunctionPoll(() =>
				pushConfig(helloConfig(), {
					api,
					projectId,
					branchId: "br-main",
				}),
			);

			expect(reads).toBe(3);
			expect(
				result.applied.find((c) => c.identifier === "function:fn1")
					?.details?.invocationUrl,
			).toBe("https://br-main.fake.neon.tech/functions/fn1");
		});

		test("fails the apply with the platform's reason when the build fails", async () => {
			const { api, projectId } = seededFake();
			stubFunctionDeploymentReads(api, "fn1", [
				{ id: 1, status: "building" },
				{
					id: 1,
					status: "failed",
					error: "bundle is missing an entry",
				},
			]);

			await withFastFunctionPoll(() =>
				expect(
					pushConfig(helloConfig(), {
						api,
						projectId,
						branchId: "br-main",
					}),
				).rejects.toSatisfy((err: unknown) => {
					expect(err).toBeInstanceOf(PlatformError);
					if (!(err instanceof PlatformError)) return false;
					expect(err.message).toContain(
						'"fn1" deployment 1 failed: bundle is missing an entry',
					);
					expect(err.details.deployments).toEqual([
						{
							slug: "fn1",
							deploymentId: 1,
							kind: "failed",
							error: "bundle is missing an entry",
						},
					]);
					return true;
				}),
			);
		});

		test("fails the apply when the build is still running at the timeout", async () => {
			const { api, projectId } = seededFake();
			stubFunctionDeploymentReads(api, "fn1", [
				{ id: 1, status: "building" },
			]);

			await withFastFunctionPoll(
				() =>
					expect(
						pushConfig(helloConfig(), {
							api,
							projectId,
							branchId: "br-main",
						}),
					).rejects.toThrow(
						/"fn1" deployment 1 did not complete within \d+s \(last seen: deployment 1 building\)/,
					),
				{ timeoutMs: "40" },
			);
		});

		test("keeps polling through a transient status read failure", async () => {
			const { api, projectId } = seededFake();
			let reads = 0;
			const originalGet = api.getBranchFunction.bind(api);
			api.getBranchFunction = async (projectId, branchId, slug) => {
				reads += 1;
				if (reads === 1) {
					throw new PlatformError(ErrorCode.ServerError, "HTTP 503", {
						details: { status: 503 },
					});
				}
				return originalGet(projectId, branchId, slug);
			};

			await withFastFunctionPoll(() =>
				pushConfig(helloConfig(), {
					api,
					projectId,
					branchId: "br-main",
				}),
			);

			expect(reads).toBe(2);
		});

		test("fails the apply when a status read is refused", async () => {
			const { api, projectId } = seededFake();
			api.getBranchFunction = async () => {
				throw new PlatformError(ErrorCode.Forbidden, "HTTP 403", {
					details: { status: 403 },
				});
			};

			await withFastFunctionPoll(() =>
				expect(
					pushConfig(helloConfig(), {
						api,
						projectId,
						branchId: "br-main",
					}),
				).rejects.toThrow(
					'"fn1" deployment 1 has an unknown status: HTTP 403',
				),
			);
		});

		test("reports every unfinished deployment, and only those", async () => {
			const { api, projectId } = seededFake();
			const secondSource = join(fnTmpDir, "second-build.ts");
			writeFileSync(
				secondSource,
				"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
			);
			const fn1Statuses = ["building", "building", "completed"] as const;
			let fn1Reads = 0;
			const originalGet = api.getBranchFunction.bind(api);
			api.getBranchFunction = async (projectId, branchId, slug) => {
				const fn = await originalGet(projectId, branchId, slug);
				if (slug === "fn1") {
					const status =
						fn1Statuses[Math.min(fn1Reads, fn1Statuses.length - 1)];
					fn1Reads += 1;
					return { ...fn, currentDeployment: { id: 1, status } };
				}
				if (slug === "fn2") {
					throw new PlatformError(ErrorCode.Forbidden, "HTTP 403", {
						details: { status: 403 },
					});
				}
				if (slug === "fn3") {
					return {
						...fn,
						currentDeployment: {
							id: 1,
							status: "failed",
							error: "boom",
						},
					};
				}
				return fn;
			};
			const config = defineConfig({
				functions: {
					fn1: { name: "One", source: fnSource },
					fn2: { name: "Two", source: secondSource },
					fn3: { name: "Three", source: secondSource },
				},
			});

			await withFastFunctionPoll(() =>
				expect(
					pushConfig(config, { api, projectId, branchId: "br-main" }),
				).rejects.toSatisfy((err: unknown) => {
					expect(err).toBeInstanceOf(PlatformError);
					if (!(err instanceof PlatformError)) return false;
					expect(err.message).not.toContain('"fn1"');
					expect(err.message).toContain(
						'"fn2" deployment 1 has an unknown status: HTTP 403',
					);
					expect(err.message).toContain(
						'"fn3" deployment 1 failed: boom',
					);
					expect(err.cause).toBeInstanceOf(PlatformError);
					return true;
				}),
			);
			expect(fn1Reads).toBe(3);
		});

		test("fails the apply when a newer deployment replaced this one", async () => {
			const { api, projectId } = seededFake();
			stubFunctionDeploymentReads(api, "fn1", [
				{ id: 2, status: "building" },
			]);

			await withFastFunctionPoll(() =>
				expect(
					pushConfig(helloConfig(), {
						api,
						projectId,
						branchId: "br-main",
					}),
				).rejects.toThrow(
					/"fn1" deployment 1 was replaced by deployment 2/,
				),
			);
		});

		test("warns instead of waiting when the adapter cannot read a function", async () => {
			const { api, projectId } = seededFake();
			Object.defineProperty(api, "getBranchFunction", {
				value: undefined,
			});

			const result = await pushConfig(helloConfig(), {
				api,
				projectId,
				branchId: "br-main",
			});

			expect(result.warnings).toEqual([
				'Did not wait for "fn1" to finish building: this NeonApi adapter does not implement getBranchFunction.',
			]);
		});

		test("waitForFunctionBuilds: false returns while the build is still running", async () => {
			const { api, projectId } = seededFake();
			stubFunctionDeploymentReads(api, "fn1", [
				{ id: 1, status: "building" },
			]);

			const result = await withFastFunctionPoll(
				() =>
					pushConfig(helloConfig(), {
						api,
						projectId,
						branchId: "br-main",
						waitForFunctionBuilds: false,
					}),
				{ timeoutMs: "40" },
			);

			expect(
				result.applied.some((c) => c.identifier === "function:fn1"),
			).toBe(true);
		});

		test("announces the functions it waits for before polling", async () => {
			const { api, projectId } = seededFake();
			const events: string[] = [];
			const originalGet = api.getBranchFunction.bind(api);
			api.getBranchFunction = async (projectId, branchId, slug) => {
				events.push(`read ${slug}`);
				return originalGet(projectId, branchId, slug);
			};

			await withFastFunctionPoll(() =>
				pushConfig(helloConfig(), {
					api,
					projectId,
					branchId: "br-main",
					onWaitForFunctionBuilds: (slugs) => {
						events.push(`wait ${slugs.join(",")}`);
					},
				}),
			);

			expect(events[0]).toBe("wait fn1");
			expect(events).toContain("read fn1");
		});

		test("a dry run reads no deployment status", async () => {
			const { api, projectId } = seededFake();

			await pushConfig(helloConfig(), {
				api,
				projectId,
				branchId: "br-main",
				dryRun: true,
			});

			expect(
				api.history.some((h) => h.method === "getBranchFunction"),
			).toBe(false);
		});
	});

	test("surfaces a first-deployed function's invocation URL in the applied details", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello World", source: fnSource } },
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		const change = result.applied.find(
			(c) => c.identifier === "function:fn1",
		);
		// The function is created on its first deploy, so its URL is not in the pre-fetched
		// preview snapshot; pushConfig re-lists the branch's functions to learn it.
		expect(change?.details?.invocationUrl).toBe(
			"https://br-main.fake.neon.tech/functions/fn1",
		);
	});

	test("reuses the pre-fetched URL for an existing function (no redundant re-list)", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-existing",
			slug: "fn1",
			name: "Hello World",
			invocationUrl: "https://x/functions/fn1",
		});
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello World", source: fnSource } },
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		const change = result.applied.find(
			(c) => c.identifier === "function:fn1",
		);
		expect(change?.details?.invocationUrl).toBe("https://x/functions/fn1");
		// The diff already fetched the function list, so the URL is known without a second
		// read: exactly one `listBranchFunctions` call (the pre-fetch).
		expect(
			api.history.filter((h) => h.method === "listBranchFunctions"),
		).toHaveLength(1);
	});

	test("dryRun plans preview steps without mutating", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: { buckets: { uploads: {} }, aiGateway: {} },
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			dryRun: true,
		});

		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ identifier: "bucket:uploads" }),
			]),
		);
		// aiGateway is always available (credential-gated), so it never produces a plan step.
		expect(result.applied.some((c) => c.identifier === "aiGateway")).toBe(
			false,
		);
		expect(api.history.some((h) => h.method === "createBranchBucket")).toBe(
			false,
		);
	});

	test("dryRun surfaces selected branch plan without mutating", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			auth: {},
			branch: () => ({ protected: true }),
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			dryRun: true,
			updateExisting: true,
		});

		expect(result.dryRun).toBe(true);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "branch",
					action: "update",
					identifier: "main",
				}),
				expect.objectContaining({
					kind: "service",
					identifier: "auth",
				}),
			]),
		);
		expect(api.history.some((h) => h.method === "updateBranch")).toBe(
			false,
		);
	});
	/**
	 * The SDK path has to report a native dependency too, not just the CLI. A warning that
	 * only reaches `neon config apply` leaves anyone deploying through `pushConfig` with a
	 * function that fails at invoke and no signal at all.
	 */
	test("returns a warning when a function bundles an undeclared native dependency", async () => {
		const { api, projectId } = seededFake();

		// A real package with a real native binary beside the entry, so the detection runs
		// against an actual node_modules layout rather than a described one.
		const pkgDir = join(fnTmpDir, "node_modules", "native-ish");
		mkdirSync(join(pkgDir, "build"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "native-ish",
				version: "1.0.0",
				main: "index.js",
			}),
		);
		writeFileSync(join(pkgDir, "index.js"), "module.exports = 1;\n");
		writeFileSync(join(pkgDir, "build", "addon.node"), "\x7fELF");

		const nativeSource = join(fnTmpDir, "uses-native.ts");
		writeFileSync(
			nativeSource,
			[
				"import addon from 'native-ish';",
				"export default { fetch(): Response { return new Response(String(addon)); } };",
				"",
			].join("\n"),
		);

		const config = defineConfig({
			preview: {
				functions: {
					resize: { name: "Resize", source: nativeSource },
				},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});

		expect(
			result.warnings.some(
				(w) =>
					w.includes("native-ish") && w.includes("externalPackages"),
			),
		).toBe(true);
	});

	test("returns no warnings for a function with nothing native in its graph", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: { hello: { name: "Hello", source: fnSource } },
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});

		expect(result.warnings).toEqual([]);
	});

	test("registers a custom domain after deploying the function", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "function:fn1",
					action: "create",
				}),
				expect.objectContaining({
					identifier: "domain:docs.example.com",
					action: "create",
				}),
			]),
		);
		const registered = api.history.filter(
			(h) => h.method === "registerBranchCustomDomain",
		);
		expect(registered).toHaveLength(1);
		expect(registered[0].args[2]).toEqual({
			domain: "docs.example.com",
			functionSlug: "fn1",
		});
		expect(result.customDomains).toEqual([
			{
				domain: "docs.example.com",
				slug: "fn1",
				cnameTarget: "custom-domains.fake.neon.tech",
			},
		]);

		const again = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(
			again.applied.some(
				(c) => c.identifier === "domain:docs.example.com",
			),
		).toBe(false);
		expect(again.customDomains).toEqual([
			{
				domain: "docs.example.com",
				slug: "fn1",
				cnameTarget: "custom-domains.fake.neon.tech",
			},
		]);
	});

	test("does not register static customDomains on a non-default branch", async () => {
		const { api, projectId } = seededFake({
			branches: [
				{ id: "br-main", name: "main", isDefault: true },
				{ id: "br-dev", name: "dev", isDefault: false },
			],
		});
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-dev",
		});
		expect(
			api.history.some((h) => h.method === "registerBranchCustomDomain"),
		).toBe(false);
		expect(
			api.history.some((h) => h.method === "listBranchCustomDomains"),
		).toBe(false);
		expect(result.customDomains).toBeUndefined();
	});

	test("dry-run on a non-default branch plans the function and not the static domain", async () => {
		const { api, projectId } = seededFake({
			branches: [
				{ id: "br-main", name: "main", isDefault: true },
				{ id: "br-dev", name: "dev", isDefault: false },
			],
		});
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-dev",
			dryRun: true,
		});
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "function:fn1",
					action: "create",
				}),
			]),
		);
		expect(
			result.applied.some(
				(c) => c.identifier === "domain:docs.example.com",
			),
		).toBe(false);
		expect(result.customDomains).toBeUndefined();
	});

	test("registers a tuning custom domain on a non-default branch", async () => {
		const { api, projectId } = seededFake({
			branches: [
				{ id: "br-main", name: "main", isDefault: true },
				{ id: "br-dev", name: "dev", isDefault: false },
			],
		});
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
			branch: (branch) => ({
				preview: {
					functions: {
						fn1: branch.isDefault
							? {}
							: { customDomains: ["preview.example.com"] },
					},
				},
			}),
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-dev",
		});
		expect(result.customDomains).toEqual([
			{
				domain: "preview.example.com",
				slug: "fn1",
				cnameTarget: "custom-domains.fake.neon.tech",
			},
		]);
		const registered = api.history.filter(
			(h) => h.method === "registerBranchCustomDomain",
		);
		expect(registered).toHaveLength(1);
		expect(registered[0].args[2]).toEqual({
			domain: "preview.example.com",
			functionSlug: "fn1",
		});
	});

	test("does not list custom domains when every function uses []", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello World",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
			branch: () => ({
				preview: {
					functions: { fn1: { customDomains: [] } },
				},
			}),
		});

		await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(
			api.history.some((h) => h.method === "listBranchCustomDomains"),
		).toBe(false);
	});

	test("retargets a domain with updateExisting via delete then register", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});

		await expect(
			pushConfig(config, { api, projectId, branchId: "br-main" }),
		).rejects.toBeInstanceOf(PushConflictError);

		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "domain:docs.example.com",
					action: "update",
				}),
			]),
		);
		const methods = api.history
			.filter(
				(h) =>
					h.method === "deleteBranchCustomDomain" ||
					h.method === "registerBranchCustomDomain",
			)
			.map((h) => h.method);
		expect(methods).toEqual([
			"deleteBranchCustomDomain",
			"registerBranchCustomDomain",
		]);
		expect(result.customDomains).toEqual([
			{
				domain: "docs.example.com",
				slug: "fn2",
				cnameTarget: "custom-domains.fake.neon.tech",
			},
		]);
	});

	test("does not retarget when the replacement deployment failed", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-fail.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		const originalGet = api.getBranchFunction?.bind(api);
		api.getBranchFunction = async (projectId, branchId, slug) => {
			const fn = await originalGet?.(projectId, branchId, slug);
			if (!fn) throw new Error("missing function");
			if (slug === "fn2") {
				return {
					...fn,
					currentDeployment: { id: 1, status: "failed" },
				};
			}
			return fn;
		};
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});

		await expect(
			pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			}),
		).rejects.toSatisfy((err: unknown) => {
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return false;
			expect(err.message).toMatch(/failed; left the previous/);
			return true;
		});
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
		expect(await api.listBranchCustomDomains(projectId, "br-main")).toEqual(
			[
				expect.objectContaining({
					domain: "docs.example.com",
					entityId: "fn1",
				}),
			],
		);
	});

	test("does not retarget while the replacement deployment is still building", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-building.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		const originalGet = api.getBranchFunction?.bind(api);
		api.getBranchFunction = async (projectId, branchId, slug) => {
			const fn = await originalGet?.(projectId, branchId, slug);
			if (!fn) throw new Error("missing function");
			if (slug === "fn2") {
				return {
					...fn,
					currentDeployment: { id: 1, status: "building" },
				};
			}
			return fn;
		};
		const previousTimeout = process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS;
		const previousInterval = process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS;
		process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS = "30";
		process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS = "5";
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		try {
			await expect(
				pushConfig(config, {
					api,
					projectId,
					branchId: "br-main",
					updateExisting: true,
				}),
			).rejects.toSatisfy((err: unknown) => {
				expect(err).toBeInstanceOf(PlatformError);
				if (!(err instanceof PlatformError)) return false;
				expect(err.message).toMatch(
					/Timed out waiting for function "fn2"/,
				);
				return true;
			});
		} finally {
			if (previousTimeout === undefined) {
				delete process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS;
			} else {
				process.env.NEON_FUNCTIONS_POLL_TIMEOUT_MS = previousTimeout;
			}
			if (previousInterval === undefined) {
				delete process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS;
			} else {
				process.env.NEON_FUNCTIONS_POLL_INTERVAL_MS = previousInterval;
			}
		}
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
	});

	test("does not retarget on a previous completed deployment while the replacement is still building", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "completed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-stale-completed.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 1, status: "completed" },
			{ id: 2, status: "building" },
		]);
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		await withFastFunctionPoll(
			async () => {
				await expect(
					pushConfig(config, {
						api,
						projectId,
						branchId: "br-main",
						updateExisting: true,
					}),
				).rejects.toSatisfy((err: unknown) => {
					expect(err).toBeInstanceOf(PlatformError);
					if (!(err instanceof PlatformError)) return false;
					expect(err.message).toMatch(
						/Timed out waiting for function "fn2"/,
					);
					return true;
				});
			},
			{ timeoutMs: "40" },
		);
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
	});

	test("retargets after this apply's replacement deployment completes", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "completed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-lag-complete.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 1, status: "completed" },
			{ id: 2, status: "building" },
			{ id: 2, status: "completed" },
		]);
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await withFastFunctionPoll(() =>
			pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			}),
		);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "domain:docs.example.com",
					action: "update",
				}),
			]),
		);
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(true);
	});

	test("does not treat a previous failed deployment as this apply's failure", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "failed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-stale-failed.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 1, status: "failed" },
			{ id: 2, status: "completed" },
		]);
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await withFastFunctionPoll(() =>
			pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			}),
		);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					identifier: "domain:docs.example.com",
					action: "update",
				}),
			]),
		);
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(true);
	});

	test("does not retarget when this apply's replacement deployment fails after a previous completed snapshot", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "completed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-new-failed.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 1, status: "completed" },
			{ id: 2, status: "failed" },
		]);
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		await withFastFunctionPoll(async () => {
			await expect(
				pushConfig(config, {
					api,
					projectId,
					branchId: "br-main",
					updateExisting: true,
				}),
			).rejects.toSatisfy((err: unknown) => {
				expect(err).toBeInstanceOf(PlatformError);
				if (!(err instanceof PlatformError)) return false;
				expect(err.message).toMatch(/failed; left the previous/);
				return true;
			});
		});
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
	});

	test("does not retarget when a newer deployment superseded this apply", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "completed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-superseded.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 3, status: "completed" },
		]);
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		await expect(
			pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			}),
		).rejects.toSatisfy((err: unknown) => {
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return false;
			expect(err.message).toMatch(
				/current deployment is 3, this apply submitted 2/,
			);
			return true;
		});
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
	});

	test("does not DELETE when ownership changed during the deployment wait", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "completed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-owner-moved.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 1, status: "completed" },
			{ id: 2, status: "completed" },
		]);
		const originalList = api.listBranchCustomDomains.bind(api);
		let lists = 0;
		api.listBranchCustomDomains = async (projId, branchId) => {
			const items = await originalList(projId, branchId);
			lists += 1;
			if (lists < 2) return items;
			return items.map((item) =>
				item.domain === "docs.example.com"
					? { ...item, entityId: "other-owner" }
					: item,
			);
		};
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		await withFastFunctionPoll(async () => {
			await expect(
				pushConfig(config, {
					api,
					projectId,
					branchId: "br-main",
					updateExisting: true,
				}),
			).rejects.toSatisfy((err: unknown) => {
				expect(err).toBeInstanceOf(PlatformError);
				if (!(err instanceof PlatformError)) return false;
				expect(err.message).toMatch(
					/planned owner was function "fn1"; observed function "other-owner"/,
				);
				expect(err.message).toMatch(/DELETE was not attempted/);
				return true;
			});
		});
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
	});

	test("failed POST after DELETE tells the user to list current ownership", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedFunction(projectId, "br-main", {
			id: "fn-2",
			slug: "fn2",
			name: "Other",
			invocationUrl: "https://x/functions/fn2",
			currentDeployment: { id: 1, status: "completed" },
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const otherSource = join(fnTmpDir, "other-post-fail.ts");
		writeFileSync(
			otherSource,
			"export default { fetch(_req: Request): Response { return new Response('ok'); } };\n",
		);
		stubFunctionDeploymentReads(api, "fn2", [
			{ id: 2, status: "completed" },
		]);
		const originalRegister = api.registerBranchCustomDomain.bind(api);
		api.registerBranchCustomDomain = async (projId, branchId, input) => {
			if (input.functionSlug === "fn2") {
				throw new PlatformError(
					ErrorCode.ServerError,
					"register exploded",
				);
			}
			return originalRegister(projId, branchId, input);
		};
		const config = defineConfig({
			preview: {
				functions: {
					fn1: { name: "Hello", source: fnSource },
					fn2: {
						name: "Other",
						source: otherSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		await expect(
			pushConfig(config, {
				api,
				projectId,
				branchId: "br-main",
				updateExisting: true,
			}),
		).rejects.toSatisfy((err: unknown) => {
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return false;
			expect(err.message).toMatch(/Deleted the previous registration/);
			expect(err.message).toMatch(/neon function domains list/);
			expect(err.message).not.toMatch(/currently unregistered/);
			return true;
		});
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(true);
	});

	test("omitted customDomains do not delete a remote registration", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const config = defineConfig({
			preview: {
				functions: { fn1: { name: "Hello", source: fnSource } },
			},
		});
		await pushConfig(config, { api, projectId, branchId: "br-main" });
		expect(
			api.history.some((h) => h.method === "deleteBranchCustomDomain"),
		).toBe(false);
		expect(await api.listBranchCustomDomains(projectId, "br-main")).toEqual(
			[
				expect.objectContaining({
					domain: "docs.example.com",
					entityId: "fn1",
				}),
			],
		);
	});

	test("rewrites a 409 from register to hostname-already-registered", async () => {
		const { api, projectId } = seededFake();
		api.seedProject({
			project: {
				id: "proj-other",
				name: "other",
				regionId: "aws-us-east-1",
				pgVersion: 17,
				orgId: "org-push",
			},
			branches: [
				{
					branch: {
						id: "br-other",
						name: "other",
						isDefault: true,
						protected: false,
					},
				},
			],
		});
		api.seedFunction("proj-other", "br-other", {
			id: "fn-x",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedCustomDomain("proj-other", "br-other", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "edge.example",
		});
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});

		await expect(
			pushConfig(config, { api, projectId, branchId: "br-main" }),
		).rejects.toSatisfy((err: unknown) => {
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return false;
			expect(err.code).toBe(ErrorCode.Conflict);
			expect(err.message).toMatch(
				/already registered to another resource/,
			);
			expect(err.message).not.toMatch(/name collision/);
			expect(err.details.status).toBe(409);
			return true;
		});
	});

	test("warns when cnameTarget is empty and keeps the empty string", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-1",
			slug: "fn1",
			name: "Hello",
			invocationUrl: "https://x/functions/fn1",
		});
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "function",
			entityId: "fn1",
			cnameTarget: "",
		});
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(result.customDomains).toEqual([
			{
				domain: "docs.example.com",
				slug: "fn1",
				cnameTarget: "",
			},
		]);
		expect(result.warnings).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/no custom-domains front door/),
			]),
		);
	});

	test("dry-run of a blocked domain omits the conflicting owner's CNAME", async () => {
		const { api, projectId } = seededFake();
		api.seedCustomDomain(projectId, "br-main", {
			domain: "docs.example.com",
			entityType: "bucket",
			entityId: "uploads",
			cnameTarget: "edge.example",
		});
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			dryRun: true,
		});
		expect(result.conflicts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ field: "customDomain" }),
			]),
		);
		expect(result.customDomains).toEqual([
			{ domain: "docs.example.com", slug: "fn1" },
		]);
	});

	test("dry-run of a new domain omits cnameTarget", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		const result = await pushConfig(config, {
			api,
			projectId,
			branchId: "br-main",
			dryRun: true,
		});
		expect(result.customDomains).toEqual([
			{ domain: "docs.example.com", slug: "fn1" },
		]);
		expect(
			api.history.some((h) => h.method === "registerBranchCustomDomain"),
		).toBe(false);
	});

	test("throws before mutations when the adapter lacks custom-domain methods", async () => {
		const { api, projectId } = seededFake();
		const stripped = api as {
			listBranchCustomDomains?: unknown;
			registerBranchCustomDomain?: unknown;
			deleteBranchCustomDomain?: unknown;
		};
		stripped.listBranchCustomDomains = undefined;
		stripped.registerBranchCustomDomain = undefined;
		stripped.deleteBranchCustomDomain = undefined;
		const config = defineConfig({
			preview: {
				functions: {
					fn1: {
						name: "Hello",
						source: fnSource,
						customDomains: ["docs.example.com"],
					},
				},
			},
		});
		await expect(
			pushConfig(config, { api, projectId, branchId: "br-main" }),
		).rejects.toSatisfy((err: unknown) => {
			expect(err).toBeInstanceOf(PlatformError);
			if (!(err instanceof PlatformError)) return false;
			expect(err.code).toBe(ErrorCode.FeatureUnavailable);
			expect(err.message).toMatch(/does not implement custom domains/);
			return true;
		});
		expect(
			api.history.some((h) => h.method === "deployBranchFunction"),
		).toBe(false);
	});
});

describe("pushConfig request scheduling", () => {
	const READS = [
		"getProject",
		"listBranches",
		"listEndpoints",
		"listBranchDatabases",
		"getNeonAuth",
		"listBranchBuckets",
	] as const;
	type Read = (typeof READS)[number];

	/** A fake whose reads wait until the test releases them, recording when each starts. */
	class GatedNeonApi extends FakeNeonApi {
		readonly started: Read[] = [];
		readonly failures = new Map<Read, Error>();
		private readonly gates = new Map<Read, () => void>();

		release(name: Read) {
			this.gates.get(name)?.();
		}

		private gate<T>(name: Read, read: () => Promise<T>): Promise<T> {
			this.started.push(name);
			return new Promise<void>((resolve) =>
				this.gates.set(name, resolve),
			).then(() => {
				const failure = this.failures.get(name);
				if (failure) throw failure;
				return read();
			});
		}

		override getProject(...args: Parameters<FakeNeonApi["getProject"]>) {
			return this.gate("getProject", () => super.getProject(...args));
		}
		override listBranches(
			...args: Parameters<FakeNeonApi["listBranches"]>
		) {
			return this.gate("listBranches", () => super.listBranches(...args));
		}
		override listEndpoints(
			...args: Parameters<FakeNeonApi["listEndpoints"]>
		) {
			return this.gate("listEndpoints", () =>
				super.listEndpoints(...args),
			);
		}
		override listBranchDatabases(
			...args: Parameters<FakeNeonApi["listBranchDatabases"]>
		) {
			return this.gate("listBranchDatabases", () =>
				super.listBranchDatabases(...args),
			);
		}
		override getNeonAuth(...args: Parameters<FakeNeonApi["getNeonAuth"]>) {
			return this.gate("getNeonAuth", () => super.getNeonAuth(...args));
		}
		override listBranchBuckets(
			...args: Parameters<FakeNeonApi["listBranchBuckets"]>
		) {
			return this.gate("listBranchBuckets", () =>
				super.listBranchBuckets(...args),
			);
		}
	}

	const config = defineConfig({
		auth: {},
		preview: { buckets: { uploads: {} } },
	});

	const gatedPush = (branchId = "br-main") => {
		const api = new GatedNeonApi();
		api.seedProject({
			project: {
				id: "proj-gate",
				name: "gate",
				regionId: "aws-us-east-1",
				pgVersion: 17,
			},
			branches: [
				{ branch: { id: "br-main", name: "main", isDefault: true } },
			],
		});
		const pushed = pushConfig(config, {
			api,
			projectId: "proj-gate",
			branchId,
			dryRun: true,
		});
		pushed.catch(() => undefined);
		return { api, pushed };
	};
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

	test("starts project, branches, and endpoints together; services and Preview together once the branch resolves", async () => {
		const { api, pushed } = gatedPush();
		await flush();
		expect(new Set(api.started)).toEqual(
			new Set(["getProject", "listBranches", "listEndpoints"]),
		);

		api.release("getProject");
		api.release("listBranches");
		api.release("listEndpoints");
		await flush();
		expect(new Set(api.started)).toEqual(
			new Set([
				"getProject",
				"listBranches",
				"listEndpoints",
				"listBranchDatabases",
				"listBranchBuckets",
			]),
		);

		for (const name of READS) api.release(name);
		await flush();
		for (const name of READS) api.release(name);
		await expect(pushed).resolves.toMatchObject({ branchName: "main" });
	});

	test("reports the project error even when the branch listing fails first", async () => {
		const { api, pushed } = gatedPush();
		api.failures.set("getProject", new Error("project failed"));
		api.failures.set("listBranches", new Error("branches failed"));
		await flush();
		api.release("listBranches");
		await flush();
		api.release("getProject");
		await expect(pushed).rejects.toThrow("project failed");
	});

	test("reports a missing branch before starting any service or Preview read", async () => {
		const { api, pushed } = gatedPush("br-gone");
		await flush();
		for (const name of READS) api.release(name);
		await expect(pushed).rejects.toMatchObject({
			code: ErrorCode.BranchNotFound,
		});
		expect(api.started).not.toContain("listBranchDatabases");
		expect(api.started).not.toContain("listBranchBuckets");
	});

	test("a synchronous Preview adapter throw leaves no unhandled rejection while services are pending", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const { api, projectId } = seededFake();
			Object.assign(api, {
				listBranchDatabases: () =>
					new Promise((_, reject) =>
						setTimeout(
							() => reject(new Error("service failed")),
							20,
						),
					),
				listBranchBuckets: () =>
					Promise.reject(new Error("buckets failed")),
				listBranchFunctions: () => {
					throw new Error("functions threw");
				},
			});
			const config = defineConfig({
				auth: {},
				preview: {
					buckets: { uploads: {} },
					functions: { fn1: { name: "Hello", source: fnSource } },
				},
			});

			await expect(
				pushConfig(config, {
					api,
					projectId,
					branchId: "br-main",
					dryRun: true,
				}),
			).rejects.toThrow("service failed");
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("reports whichever of the branch and endpoint reads rejects first, as when called directly", async () => {
		const { api, projectId } = seededFake();
		Object.assign(api, {
			listBranches: () =>
				new Promise((_, reject) =>
					queueMicrotask(() => reject(new Error("branches failed"))),
				),
			listEndpoints: () => Promise.reject(new Error("endpoints failed")),
		});

		await expect(
			pushConfig(defineConfig({}), {
				api,
				projectId,
				branchId: "br-main",
				dryRun: true,
			}),
		).rejects.toThrow("endpoints failed");
	});

	test("reports an endpoint read's synchronous throw over an already-rejected branch read, as when called directly", async () => {
		const { api, projectId } = seededFake();
		const branchesFailed = Promise.reject(new Error("branches failed"));
		branchesFailed.catch(() => undefined);
		Object.assign(api, {
			listBranches: () => branchesFailed,
			listEndpoints: () => {
				throw new Error("endpoints threw");
			},
		});

		await expect(
			pushConfig(defineConfig({}), {
				api,
				projectId,
				branchId: "br-main",
				dryRun: true,
			}),
		).rejects.toThrow("endpoints threw");
	});

	test("reports a service error before a Preview error that arrives first", async () => {
		const { api, pushed } = gatedPush();
		api.failures.set("listBranchDatabases", new Error("databases failed"));
		api.failures.set("listBranchBuckets", new Error("buckets failed"));
		await flush();
		api.release("getProject");
		api.release("listBranches");
		api.release("listEndpoints");
		await flush();
		api.release("listBranchBuckets");
		await flush();
		api.release("listBranchDatabases");
		await expect(pushed).rejects.toThrow("databases failed");
	});
});
