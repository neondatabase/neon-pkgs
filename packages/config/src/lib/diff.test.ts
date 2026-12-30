import { describe, expect, test } from "vitest";
import { defineConfig, resolveConfig } from "./define-config.js";
import { diffConfig, type PlanStep, type RemoteState } from "./diff.js";
import type {
	NeonScheduleTriggerSnapshot,
	NeonTriggerSnapshot,
} from "./neon-api.js";
import type { ResolvedFunctionTrigger } from "./types.js";

describe("diffConfig", () => {
	const remote: RemoteState = {
		projectId: "proj",
		branch: {
			id: "br-main",
			name: "main",
			isDefault: true,
			protected: false,
		},
		endpoint: {
			id: "ep",
			branchId: "br-main",
			type: "read_write" as const,
			autoscalingLimitMinCu: 0.25,
			autoscalingLimitMaxCu: 1,
			suspendTimeout: "5m",
		},
		services: {
			databaseName: "neondb",
			authEnabled: false,
			dataApiEnabled: false,
		},
	};

	test("plans service enables", () => {
		const diff = diffConfig(
			{ authEnabled: true, dataApiEnabled: true },
			remote,
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"enable-auth",
			"enable-data-api",
		]);
	});

	test("creates a Neon-Auth Data API before Neon Auth so the Data API never races POST /auth", () => {
		const diff = diffConfig(
			{
				authEnabled: true,
				dataApiEnabled: true,
				dataApi: { authProvider: "neon" },
			},
			remote,
			{ updateExisting: false },
		);
		expect(diff.plan).toEqual([
			{
				kind: "enable-data-api",
				projectId: "proj",
				branchId: "br-main",
				branchName: "main",
				databaseName: "neondb",
				input: { authProvider: "neon" },
			},
			{
				kind: "enable-auth",
				projectId: "proj",
				branchId: "br-main",
				branchName: "main",
				databaseName: "neondb",
			},
		]);
	});

	test("keeps Neon Auth first when the Data API does not use it or already exists", () => {
		const external = diffConfig(
			{
				authEnabled: true,
				dataApiEnabled: true,
				dataApi: {
					authProvider: "external",
					jwksUrl: "https://idp.example.com/jwks.json",
				},
			},
			remote,
			{ updateExisting: false },
		);
		expect(external.plan.map((p) => p.kind)).toEqual([
			"enable-auth",
			"enable-data-api",
		]);

		const existingDataApi = diffConfig(
			{
				authEnabled: true,
				dataApiEnabled: true,
				dataApi: { authProvider: "neon" },
			},
			{
				...remote,
				services: {
					databaseName: "neondb",
					authEnabled: false,
					dataApiEnabled: true,
				},
			},
			{ updateExisting: false },
		);
		expect(existingDataApi.plan.map((p) => p.kind)).toEqual([
			"enable-auth",
		]);
	});

	test("enable-data-api carries the resolved create input (auth wiring + settings)", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: true,
				dataApi: {
					authProvider: "external",
					jwksUrl: "https://idp.example.com/jwks.json",
					settings: { dbMaxRows: 500 },
				},
			},
			remote,
			{ updateExisting: false },
		);
		expect(diff.plan).toEqual([
			{
				kind: "enable-data-api",
				projectId: "proj",
				branchId: "br-main",
				branchName: "main",
				databaseName: "neondb",
				input: {
					authProvider: "external",
					jwksUrl: "https://idp.example.com/jwks.json",
					settings: { dbMaxRows: 500 },
				},
			},
		]);
	});

	test("Data API settings drift is a conflict unless updateExisting is set", () => {
		const enabledRemote: RemoteState = {
			...remote,
			services: {
				databaseName: "neondb",
				authEnabled: false,
				dataApiEnabled: true,
				dataApiSettings: { dbMaxRows: 100 },
			},
		};
		const desired = {
			authEnabled: false,
			dataApiEnabled: true,
			dataApi: {
				authProvider: "neon" as const,
				settings: { dbMaxRows: 500 },
			},
		};
		const conflictDiff = diffConfig(desired, enabledRemote, {
			updateExisting: false,
		});
		expect(conflictDiff.plan).toEqual([]);
		expect(conflictDiff.conflicts[0]).toMatchObject({
			field: "dataApi.settings",
			current: { dbMaxRows: 100 },
			desired: { dbMaxRows: 500 },
		});

		const updateDiff = diffConfig(desired, enabledRemote, {
			updateExisting: true,
		});
		expect(updateDiff.conflicts).toEqual([]);
		expect(updateDiff.plan[0]).toMatchObject({
			kind: "update-data-api",
			databaseName: "neondb",
			settings: { dbMaxRows: 500 },
		});
	});

	test("no Data API update when settings match or are unreported", () => {
		const desired = {
			authEnabled: false,
			dataApiEnabled: true,
			dataApi: {
				authProvider: "neon" as const,
				settings: { dbMaxRows: 500 },
			},
		};
		// Matching remote settings → no plan, no conflict.
		const matched = diffConfig(
			desired,
			{
				...remote,
				services: {
					databaseName: "neondb",
					authEnabled: false,
					dataApiEnabled: true,
					dataApiSettings: { dbMaxRows: 500 },
				},
			},
			{ updateExisting: true },
		);
		expect(matched.plan).toEqual([]);
		expect(matched.conflicts).toEqual([]);

		// Remote settings not reported (null) → cannot diff, so no update is planned.
		const unreported = diffConfig(
			desired,
			{
				...remote,
				services: {
					databaseName: "neondb",
					authEnabled: false,
					dataApiEnabled: true,
					dataApiSettings: null,
				},
			},
			{ updateExisting: true },
		);
		expect(unreported.plan).toEqual([]);
		expect(unreported.conflicts).toEqual([]);
	});

	test("explicit dataApi false plans disable when the remote integration is on", () => {
		const enabledRemote: RemoteState = {
			...remote,
			services: {
				databaseName: "neondb",
				authEnabled: false,
				dataApiEnabled: true,
			},
		};
		const desired = {
			authEnabled: false,
			dataApiEnabled: false,
			dataApiPolicy: "disabled" as const,
		};
		const conflictDiff = diffConfig(desired, enabledRemote, {
			updateExisting: false,
		});
		expect(conflictDiff.plan).toEqual([]);
		expect(conflictDiff.conflicts[0]).toMatchObject({
			field: "dataApi",
			current: true,
			desired: false,
		});

		const updateDiff = diffConfig(desired, enabledRemote, {
			updateExisting: true,
		});
		expect(updateDiff.conflicts).toEqual([]);
		expect(updateDiff.plan[0]).toMatchObject({
			kind: "disable-data-api",
			databaseName: "neondb",
		});
	});

	test("omitted dataApi does not disable an existing integration", () => {
		const diff = diffConfig(
			{ authEnabled: false, dataApiEnabled: false },
			{
				...remote,
				services: {
					databaseName: "neondb",
					authEnabled: false,
					dataApiEnabled: true,
				},
			},
			{ updateExisting: true },
		);
		expect(diff.plan).toEqual([]);
		expect(diff.conflicts).toEqual([]);
	});

	test("plans Realtime enablement and leaves it unmanaged when omitted", () => {
		const enabled = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				realtimePolicy: "enabled",
				realtime: {
					allowedOrigins: ["https://app.example.com"],
				},
			},
			{
				...remote,
				realtime: { enabled: false, pending: false },
			},
			{ updateExisting: false },
		);
		expect(enabled.plan).toEqual([
			{
				kind: "enable-realtime",
				projectId: "proj",
				branchId: "br-main",
				branchName: "main",
				input: { allowedOrigins: ["https://app.example.com"] },
			},
		]);

		const omitted = diffConfig(
			{ authEnabled: false, dataApiEnabled: false },
			{
				...remote,
				realtime: { enabled: true, pending: false },
			},
			{ updateExisting: true },
		);
		expect(omitted).toEqual({ plan: [], conflicts: [] });
	});

	test("Realtime origin drift and disablement require updateExisting", () => {
		const enabledRemote: RemoteState = {
			...remote,
			realtime: {
				enabled: true,
				pending: false,
				allowedOrigins: ["https://old.example.com"],
			},
		};
		const originPolicy = {
			authEnabled: false,
			dataApiEnabled: false,
			realtimePolicy: "enabled" as const,
			realtime: { allowedOrigins: ["https://app.example.com"] },
		};
		expect(
			diffConfig(originPolicy, enabledRemote, {
				updateExisting: false,
			}).conflicts[0],
		).toMatchObject({ field: "preview.realtime.allowedOrigins" });
		expect(
			diffConfig(originPolicy, enabledRemote, {
				updateExisting: true,
			}).plan[0],
		).toMatchObject({
			kind: "update-realtime",
			input: { allowedOrigins: ["https://app.example.com"] },
		});

		const disabledPolicy = {
			authEnabled: false,
			dataApiEnabled: false,
			realtimePolicy: "disabled" as const,
		};
		expect(
			diffConfig(disabledPolicy, enabledRemote, {
				updateExisting: false,
			}).conflicts[0],
		).toMatchObject({ field: "preview.realtime", desired: false });
		expect(
			diffConfig(disabledPolicy, enabledRemote, {
				updateExisting: true,
			}).plan[0],
		).toMatchObject({ kind: "disable-realtime" });
	});

	describe("search", () => {
		const available = [
			{ name: "lakebase_text" },
			{ name: "lakebase_vector" },
		];
		const withSearch = (
			extensions: { name: string; installedVersion?: string }[],
		): RemoteState => ({
			...remote,
			search: { databaseName: "neondb", extensions, pgVersion: 17 },
		});
		const enabled = {
			authEnabled: false,
			dataApiEnabled: false,
			searchPolicy: "enabled" as const,
		};
		const disabled = { ...enabled, searchPolicy: "disabled" as const };

		test("installs both extensions when neither is installed", () => {
			expect(
				diffConfig(enabled, withSearch(available), {
					updateExisting: false,
				}),
			).toEqual({
				plan: [
					{
						kind: "enable-search",
						projectId: "proj",
						branchId: "br-main",
						branchName: "main",
						databaseName: "neondb",
						extensions: ["lakebase_vector", "lakebase_text"],
					},
				],
				conflicts: [],
			});
		});

		test("installs only the missing extension", () => {
			const diff = diffConfig(
				enabled,
				withSearch([
					{ name: "lakebase_text" },
					{ name: "lakebase_vector", installedVersion: "1.1.2" },
				]),
				{ updateExisting: false },
			);
			expect(diff.plan).toMatchObject([
				{ kind: "enable-search", extensions: ["lakebase_text"] },
			]);
		});

		test("plans nothing when both are installed", () => {
			const installed = withSearch([
				{ name: "lakebase_text", installedVersion: "0.1.3" },
				{ name: "lakebase_vector", installedVersion: "1.1.2" },
			]);
			expect(
				diffConfig(enabled, installed, { updateExisting: true }),
			).toEqual({ plan: [], conflicts: [] });
		});

		test("reports a conflict naming the Postgres version when the extensions are unavailable", () => {
			const diff = diffConfig(
				enabled,
				{
					...remote,
					search: {
						databaseName: "neondb",
						extensions: [],
						pgVersion: 15,
					},
				},
				{ updateExisting: true },
			);
			expect(diff.plan).toEqual([]);
			expect(diff.conflicts).toEqual([
				{
					kind: "branch",
					identifier: "main",
					field: "search",
					current: "unavailable",
					desired: true,
					reason: "The branch's Postgres does not offer lakebase_vector, lakebase_text. Lakebase Search requires Postgres 16 or later. This project runs Postgres 15.",
				},
			]);
		});

		test("drops installed extensions only with updateExisting", () => {
			const installed = withSearch([
				{ name: "lakebase_text", installedVersion: "0.1.3" },
				{ name: "lakebase_vector", installedVersion: "1.1.2" },
			]);
			expect(
				diffConfig(disabled, installed, { updateExisting: false }),
			).toMatchObject({
				plan: [],
				conflicts: [
					{
						field: "search",
						current:
							"installed (lakebase_vector, lakebase_text in neondb)",
						desired: false,
					},
				],
			});
			expect(
				diffConfig(disabled, installed, { updateExisting: true }),
			).toMatchObject({
				plan: [
					{
						kind: "disable-search",
						databaseName: "neondb",
						extensions: ["lakebase_text", "lakebase_vector"],
					},
				],
				conflicts: [],
			});
		});

		test("plans nothing for search: false when nothing is installed", () => {
			expect(
				diffConfig(disabled, withSearch(available), {
					updateExisting: true,
				}),
			).toEqual({ plan: [], conflicts: [] });
		});

		test("ignores extension state when the policy omits search", () => {
			expect(
				diffConfig(
					{ authEnabled: false, dataApiEnabled: false },
					withSearch([
						{ name: "lakebase_text", installedVersion: "0.1.3" },
					]),
					{ updateExisting: true },
				),
			).toEqual({ plan: [], conflicts: [] });
		});

		test("throws when the policy sets search but the remote state has no snapshot", () => {
			expect(() =>
				diffConfig(enabled, remote, { updateExisting: false }),
			).toThrow(/no `search` snapshot/);
		});
	});

	test("does not update Realtime when allowed origins only differ in order", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				realtimePolicy: "enabled",
				realtime: {
					allowedOrigins: [
						"https://app.example.com",
						"http://localhost:3000",
					],
				},
			},
			{
				...remote,
				realtime: {
					enabled: true,
					pending: false,
					allowedOrigins: [
						"http://localhost:3000",
						"https://app.example.com",
					],
				},
			},
			{ updateExisting: true },
		);
		expect(diff).toEqual({ plan: [], conflicts: [] });
	});

	test('treats "*" and the empty list the API reports for it as the same origins', () => {
		const anyOriginPolicy = {
			authEnabled: false,
			dataApiEnabled: false,
			realtimePolicy: "enabled" as const,
			realtime: { allowedOrigins: ["*"] },
		};
		const anyOriginRemote: RemoteState = {
			...remote,
			realtime: { enabled: true, pending: false, allowedOrigins: [] },
		};
		for (const updateExisting of [false, true]) {
			expect(
				diffConfig(anyOriginPolicy, anyOriginRemote, {
					updateExisting,
				}),
			).toEqual({ plan: [], conflicts: [] });
		}

		expect(
			diffConfig(
				anyOriginPolicy,
				{
					...remote,
					realtime: {
						enabled: true,
						pending: false,
						allowedOrigins: ["https://app.example.com"],
					},
				},
				{ updateExisting: false },
			).conflicts[0],
		).toMatchObject({
			field: "preview.realtime.allowedOrigins",
			current: ["https://app.example.com"],
			desired: ["*"],
		});

		expect(
			diffConfig(
				{
					...anyOriginPolicy,
					realtime: { allowedOrigins: ["https://app.example.com"] },
				},
				anyOriginRemote,
				{ updateExisting: false },
			).conflicts[0],
		).toMatchObject({
			field: "preview.realtime.allowedOrigins",
			current: [],
			desired: ["https://app.example.com"],
		});
	});

	test("reports compute drift unless updateExisting is set", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				postgres: { computeSettings: { autoscalingLimitMaxCu: 2 } },
			},
			remote,
			{ updateExisting: false },
		);
		expect(diff.conflicts[0]).toMatchObject({ field: "computeSettings" });
	});

	test("plans mutable branch updates with updateExisting", () => {
		const diff = diffConfig(
			{ authEnabled: false, dataApiEnabled: false, protected: true },
			remote,
			{ updateExisting: true },
		);
		expect(diff.plan[0]).toMatchObject({
			kind: "update-branch-protected",
			branchId: "br-main",
		});
	});

	test("plans preview deploy + bucket when nothing exists (aiGateway is never provisioned)", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [{ name: "uploads", access: "private" }],
					// aiGateway is always available (credential-gated), so even when the
					// policy enables it the diff emits no provisioning step for it.
					aiGatewayEnabled: true,
				},
			},
			{
				...remote,
				preview: {
					buckets: [],
					functions: [],
					triggers: [],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"create-bucket",
			"deploy-function",
		]);
		// A brand-new function is created by its first deployment, so the single
		// deploy-function step is flagged as not-yet-existing.
		const deploy = diff.plan.find((p) => p.kind === "deploy-function");
		expect(deploy).toMatchObject({ functionExists: false });
	});

	test("re-deploys an existing function and never plans an aiGateway step", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [{ name: "uploads", access: "private" }],
					aiGatewayEnabled: true,
				},
			},
			{
				...remote,
				preview: {
					buckets: [{ name: "uploads", accessLevel: "private" }],
					functions: [
						{
							id: "fn-1",
							slug: "fn1",
							name: "Hello World",
							invocationUrl: "https://x/functions/fn1",
						},
					],
					triggers: [],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
		// The function already exists remotely, so its deploy is flagged as an update.
		const deploy = diff.plan.find((p) => p.kind === "deploy-function");
		expect(deploy).toMatchObject({ functionExists: true });
		expect(deploy).not.toHaveProperty("rename");
	});

	test("refuses to change a deployed function's runtime", () => {
		const remoteFunction = (runtime: string) => ({
			...remote,
			preview: {
				buckets: [],
				functions: [
					{
						id: "fn-1",
						slug: "api",
						name: "api",
						invocationUrl: "https://x/functions/api",
						runtime,
					},
				],
				triggers: [],
			},
		});
		const desired = {
			authEnabled: false,
			dataApiEnabled: false,
			preview: {
				functions: [
					{
						slug: "api",
						name: "api",
						source: "./api",
						env: {},
						runtime: "python314" as const,
						bundler: "esbuild" as const,
						entrypoint: "main:app",
					},
				],
				buckets: [],
				aiGatewayEnabled: false,
			},
		};
		const changed = diffConfig(desired, remoteFunction("nodejs24"), {
			updateExisting: true,
		});
		expect(changed.plan).toEqual([]);
		expect(changed.conflicts).toEqual([
			expect.objectContaining({
				identifier: "api",
				field: "runtime",
				current: "nodejs24",
				desired: "python314",
			}),
		]);
		expect(changed.conflicts[0]?.reason).toContain(
			"add it under a new key",
		);

		const same = diffConfig(desired, remoteFunction("python314"), {
			updateExisting: false,
		});
		expect(same.conflicts).toEqual([]);
		expect(same.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
	});

	describe("function display name", () => {
		test.each([
			"functions",
			"preview.functions",
		])("plans deploys with default and explicit names from %s", (path) => {
			const functions = {
				api: { source: "./api.ts" },
				worker: { name: "Background worker", source: "./worker.ts" },
			};
			const config = defineConfig(
				path === "functions"
					? { functions }
					: { preview: { functions } },
			);
			const resolved = resolveConfig(config, {
				name: "main",
				exists: true,
			});
			const { plan } = diffConfig(resolved, remote, {
				updateExisting: false,
			});

			expect(plan).toMatchObject([
				{ kind: "deploy-function", fn: { slug: "api", name: "api" } },
				{
					kind: "deploy-function",
					fn: { slug: "worker", name: "Background worker" },
					rename: { current: "worker", desired: "Background worker" },
				},
			]);
			expect(plan[0]).not.toHaveProperty("rename");
		});

		const planDeploy = (desiredName: string, remoteName?: string) => {
			const diff = diffConfig(
				{
					authEnabled: false,
					dataApiEnabled: false,
					preview: {
						functions: [
							{
								slug: "sum",
								name: desiredName,
								source: "./sum.ts",
								env: {},
								runtime: "nodejs24",
								bundler: "esbuild",
							},
						],
						buckets: [],
						aiGatewayEnabled: false,
					},
				},
				{
					...remote,
					preview: {
						buckets: [],
						functions:
							remoteName === undefined
								? []
								: [
										{
											id: "fn-sum",
											slug: "sum",
											name: remoteName,
											invocationUrl:
												"https://x/functions/sum",
										},
									],
						triggers: [],
					},
				},
				{ updateExisting: false },
			);
			return diff.plan.find((p) => p.kind === "deploy-function");
		};

		test("a new function is renamed from the slug its first deploy gives it", () => {
			expect(planDeploy("sum of two numbers")).toMatchObject({
				rename: { current: "sum", desired: "sum of two numbers" },
			});
		});

		test("a new function named like its slug needs no rename", () => {
			expect(planDeploy("sum")).not.toHaveProperty("rename");
		});

		test("an existing function is renamed from its remote name", () => {
			expect(planDeploy("Sum two numbers", "sum")).toMatchObject({
				functionExists: true,
				rename: { current: "sum", desired: "Sum two numbers" },
			});
		});

		test("an existing function that already has the name is not renamed", () => {
			expect(
				planDeploy("sum of two numbers", "sum of two numbers"),
			).not.toHaveProperty("rename");
		});

		test("surrounding whitespace, which the API trims, does not plan a rename", () => {
			expect(planDeploy("  Sum  ", "Sum")).not.toHaveProperty("rename");
		});
	});

	test("plans a schedule trigger after the function deploy", () => {
		const hourly = {
			type: "schedule" as const,
			name: "hourly",
			functionSlug: "fn1",
			cron: "0 * * * *",
			functionPath: "/",
			enabled: true,
		};
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [],
					aiGatewayEnabled: false,
				},
				triggers: [hourly],
			},
			{
				...remote,
				preview: { buckets: [], functions: [], triggers: [] },
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"deploy-function",
			"create-trigger",
		]);
		expect(diff.plan[1]).toMatchObject({
			kind: "create-trigger",
			functionSlug: "fn1",
			trigger: hourly,
		});
	});

	test("plans an update when an existing trigger's cron drifts", () => {
		const hourly = {
			type: "schedule" as const,
			name: "hourly",
			functionSlug: "fn1",
			cron: "0 * * * *",
			functionPath: "/",
			enabled: true,
		};
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [],
					aiGatewayEnabled: false,
				},
				triggers: [hourly],
			},
			{
				...remote,
				preview: {
					buckets: [],
					functions: [
						{
							id: "fn-1",
							slug: "fn1",
							name: "Hello World",
							invocationUrl: "https://x/functions/fn1",
						},
					],
					triggers: [
						{
							type: "schedule",
							triggerId: "trg-1",
							name: "hourly",
							functionSlug: "fn1",
							functionPath: "/",
							cron: "0 0 * * *",
							enabled: true,
							inherited: false,
							nextRunAt: "2026-01-02T00:00:00Z",
						},
					],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"deploy-function",
			"update-trigger",
		]);
		expect(diff.plan[1]).toMatchObject({
			kind: "update-trigger",
			triggerId: "trg-1",
			functionSlug: "fn1",
			trigger: hourly,
			changes: [
				{ field: "cron", current: "0 0 * * *", desired: "0 * * * *" },
			],
		});
	});

	describe("trigger enabled state", () => {
		const policy = (trigger: ResolvedFunctionTrigger) => ({
			authEnabled: false,
			dataApiEnabled: false,
			preview: { functions: [], buckets: [], aiGatewayEnabled: false },
			triggers: [trigger],
		});
		const withTriggers = (
			triggers: NeonTriggerSnapshot[],
		): RemoteState => ({
			...remote,
			preview: { buckets: [], functions: [], triggers },
		});
		const nightly = {
			type: "schedule" as const,
			name: "nightly",
			functionSlug: "fn1",
			cron: "0 3 * * *",
			functionPath: "/",
		};
		const remoteNightly = (
			overrides: Partial<NeonScheduleTriggerSnapshot> = {},
		): NeonScheduleTriggerSnapshot => ({
			type: "schedule",
			triggerId: "trg-1",
			name: "nightly",
			functionSlug: "fn1",
			functionPath: "/",
			cron: "0 3 * * *",
			enabled: false,
			inherited: false,
			nextRunAt: null,
			...overrides,
		});
		const triggerSteps = (
			trigger: ResolvedFunctionTrigger,
			snapshot: NeonTriggerSnapshot,
		) =>
			diffConfig(policy(trigger), withTriggers([snapshot]), {
				updateExisting: false,
			}).plan.filter(
				(step): step is Extract<PlanStep, { kind: "update-trigger" }> =>
					step.kind === "update-trigger",
			);

		test("an omitted enabled leaves a disabled trigger alone", () => {
			expect(triggerSteps(nightly, remoteNightly())).toEqual([]);
		});

		test("an omitted enabled leaves an inherited disabled trigger alone", () => {
			expect(
				triggerSteps(nightly, remoteNightly({ inherited: true })),
			).toEqual([]);
		});

		test("an omitted enabled is not sent when another field changes", () => {
			const steps = triggerSteps(
				{ ...nightly, cron: "*/30 * * * *" },
				remoteNightly(),
			);
			expect(steps).toMatchObject([
				{
					changes: [
						{
							field: "cron",
							current: "0 3 * * *",
							desired: "*/30 * * * *",
						},
					],
				},
			]);
			expect(steps[0]?.trigger).not.toHaveProperty("enabled");
		});

		test("an explicit enabled: true re-enables a disabled trigger", () => {
			expect(
				triggerSteps({ ...nightly, enabled: true }, remoteNightly()),
			).toMatchObject([
				{
					changes: [
						{ field: "enabled", current: false, desired: true },
					],
				},
			]);
		});

		test("an explicit enabled: false disables an enabled trigger", () => {
			expect(
				triggerSteps(
					{ ...nightly, enabled: false },
					remoteNightly({ enabled: true }),
				),
			).toMatchObject([
				{
					changes: [
						{ field: "enabled", current: true, desired: false },
					],
				},
			]);
		});

		test("a storage trigger reports prefix changes and ignores an omitted enabled", () => {
			const remoteUpload: NeonTriggerSnapshot = {
				type: "storage_object_created",
				triggerId: "trg-2",
				name: "on-upload",
				functionSlug: "fn1",
				functionPath: "/",
				bucketName: "assets",
				enabled: false,
				inherited: false,
			};
			const steps = triggerSteps(
				{
					type: "storage_object_created",
					name: "on-upload",
					functionSlug: "fn1",
					functionPath: "/",
					bucketName: "assets",
					prefix: "logos/",
				},
				remoteUpload,
			);
			expect(steps).toMatchObject([
				{
					changes: [
						{ field: "prefix", current: null, desired: "logos/" },
					],
				},
			]);
		});
	});

	test("leaves undeclared remote triggers alone", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [],
					aiGatewayEnabled: false,
				},
			},
			{
				...remote,
				preview: {
					buckets: [],
					functions: [
						{
							id: "fn-1",
							slug: "fn1",
							name: "Hello World",
							invocationUrl: "https://x/functions/fn1",
						},
					],
					triggers: [
						{
							type: "schedule",
							triggerId: "trg-orphan",
							name: "nightly",
							functionSlug: "fn1",
							functionPath: "/",
							cron: "0 0 * * *",
							enabled: true,
							inherited: false,
							nextRunAt: "2026-01-02T00:00:00Z",
						},
					],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
	});

	test("plans a storage_object_created trigger after the function deploy", () => {
		const onUpload = {
			type: "storage_object_created" as const,
			name: "on-upload",
			functionSlug: "fn1",
			bucketName: "assets",
			prefix: "logos/",
			functionPath: "/object",
			enabled: true,
		};
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [{ name: "assets", access: "public_read" }],
					aiGatewayEnabled: false,
				},
				triggers: [onUpload],
			},
			{
				...remote,
				preview: { buckets: [], functions: [], triggers: [] },
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"create-bucket",
			"deploy-function",
			"create-trigger",
		]);
		expect(diff.plan[2]).toMatchObject({
			kind: "create-trigger",
			functionSlug: "fn1",
			trigger: onUpload,
		});
	});

	test("plans an update when an existing storage trigger's prefix drifts", () => {
		const onUpload = {
			type: "storage_object_created" as const,
			name: "on-upload",
			functionSlug: "fn1",
			bucketName: "assets",
			prefix: "logos/",
			functionPath: "/object",
			enabled: true,
		};
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [{ name: "assets", access: "public_read" }],
					aiGatewayEnabled: false,
				},
				triggers: [onUpload],
			},
			{
				...remote,
				preview: {
					buckets: [{ name: "assets", accessLevel: "public_read" }],
					functions: [
						{
							id: "fn-1",
							slug: "fn1",
							name: "Hello World",
							invocationUrl: "https://x/functions/fn1",
						},
					],
					triggers: [
						{
							triggerId: "trg-1",
							type: "storage_object_created",
							name: "on-upload",
							functionSlug: "fn1",
							functionPath: "/object",
							bucketName: "assets",
							prefix: "incoming/",
							enabled: true,
							inherited: false,
						},
					],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"deploy-function",
			"update-trigger",
		]);
		expect(diff.plan[1]).toMatchObject({
			kind: "update-trigger",
			triggerId: "trg-1",
			trigger: onUpload,
		});
	});

	test("conflicts when a trigger name exists as a different type", () => {
		const onUpload = {
			type: "storage_object_created" as const,
			name: "hourly",
			functionSlug: "fn1",
			bucketName: "assets",
			functionPath: "/",
			enabled: true,
		};
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{
							slug: "fn1",
							name: "Hello World",
							source: "./hello.ts",
							env: {},
							runtime: "nodejs24",
							bundler: "esbuild",
						},
					],
					buckets: [{ name: "assets", access: "public_read" }],
					aiGatewayEnabled: false,
				},
				triggers: [onUpload],
			},
			{
				...remote,
				preview: {
					buckets: [{ name: "assets", accessLevel: "public_read" }],
					functions: [
						{
							id: "fn-1",
							slug: "fn1",
							name: "Hello World",
							invocationUrl: "https://x/functions/fn1",
						},
					],
					triggers: [
						{
							triggerId: "trg-1",
							type: "schedule",
							name: "hourly",
							functionSlug: "fn1",
							functionPath: "/",
							cron: "0 * * * *",
							enabled: true,
							inherited: false,
							nextRunAt: "2026-01-02T00:00:00Z",
						},
					],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
		expect(diff.conflicts).toEqual([
			expect.objectContaining({
				field: "trigger",
				current: "schedule",
				desired: "storage_object_created",
			}),
		]);
	});

	const helloFn = {
		slug: "fn1",
		name: "Hello World",
		source: "./hello.ts",
		env: {},
		runtime: "nodejs24" as const,
		bundler: "esbuild" as const,
	};

	test("plans a custom-domain register after the function deploy", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{ ...helloFn, customDomains: ["docs.example.com"] },
					],
					buckets: [],
					aiGatewayEnabled: false,
				},
			},
			{
				...remote,
				preview: { buckets: [], functions: [], triggers: [] },
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual([
			"deploy-function",
			"register-custom-domain",
		]);
		expect(diff.plan[1]).toMatchObject({
			kind: "register-custom-domain",
			functionSlug: "fn1",
			domain: "docs.example.com",
		});
	});

	test("does not plan a domain step when the function already owns it", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{ ...helloFn, customDomains: ["docs.example.com"] },
					],
					buckets: [],
					aiGatewayEnabled: false,
				},
			},
			{
				...remote,
				preview: {
					buckets: [],
					functions: [],
					triggers: [],
					customDomains: [
						{
							domain: "docs.example.com",
							entityType: "function",
							entityId: "fn1",
							cnameTarget: "edge.example",
						},
					],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
	});

	test("omitted customDomains leave remote registrations alone", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [helloFn],
					buckets: [],
					aiGatewayEnabled: false,
				},
			},
			{
				...remote,
				preview: {
					buckets: [],
					functions: [],
					triggers: [],
					customDomains: [
						{
							domain: "docs.example.com",
							entityType: "function",
							entityId: "fn1",
							cnameTarget: "edge.example",
						},
					],
				},
			},
			{ updateExisting: false },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
	});

	test("retargets a domain to another function only with updateExisting", () => {
		const other = { ...helloFn, slug: "fn2" };
		const remoteState = {
			...remote,
			preview: {
				buckets: [],
				functions: [],
				triggers: [],
				customDomains: [
					{
						domain: "docs.example.com",
						entityType: "function",
						entityId: "fn1",
						cnameTarget: "edge.example",
					},
				],
			},
		};
		const desired = {
			authEnabled: false,
			dataApiEnabled: false,
			preview: {
				functions: [
					helloFn,
					{ ...other, customDomains: ["docs.example.com"] },
				],
				buckets: [],
				aiGatewayEnabled: false,
			},
		};
		const blocked = diffConfig(desired, remoteState, {
			updateExisting: false,
		});
		expect(blocked.plan.map((p) => p.kind)).toEqual([
			"deploy-function",
			"deploy-function",
		]);
		expect(blocked.conflicts).toEqual([
			expect.objectContaining({
				field: "customDomain",
				current: "fn1",
				desired: "fn2",
			}),
		]);
		expect(blocked.conflicts[0]?.reason).toMatch(/updateExisting/);

		const allowed = diffConfig(desired, remoteState, {
			updateExisting: true,
		});
		expect(allowed.plan.map((p) => p.kind)).toEqual([
			"deploy-function",
			"deploy-function",
			"retarget-custom-domain",
		]);
		expect(allowed.plan[2]).toMatchObject({
			kind: "retarget-custom-domain",
			functionSlug: "fn2",
			previousSlug: "fn1",
			domain: "docs.example.com",
		});
	});

	test("unknown entity types are blocking even with updateExisting", () => {
		const diff = diffConfig(
			{
				authEnabled: false,
				dataApiEnabled: false,
				preview: {
					functions: [
						{ ...helloFn, customDomains: ["docs.example.com"] },
					],
					buckets: [],
					aiGatewayEnabled: false,
				},
			},
			{
				...remote,
				preview: {
					buckets: [],
					functions: [],
					triggers: [],
					customDomains: [
						{
							domain: "docs.example.com",
							entityType: "bucket",
							entityId: "uploads",
							cnameTarget: "edge.example",
						},
					],
				},
			},
			{ updateExisting: true },
		);
		expect(diff.plan.map((p) => p.kind)).toEqual(["deploy-function"]);
		expect(diff.conflicts).toEqual([
			expect.objectContaining({ field: "customDomain" }),
		]);
		expect(diff.conflicts[0]?.reason).not.toMatch(/updateExisting/);
	});
});
