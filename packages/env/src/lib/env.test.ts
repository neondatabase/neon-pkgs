import {
	defineConfig,
	ErrorCode,
	type GetConnectionUriInput,
	PlatformError,
} from "@neon/config/v1";
import {
	fetchEnv,
	fetchEnvKeys,
	type NeonAuthEnv,
	type NeonEnv,
	toEntries,
} from "@neon-internals/env-core/env";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { FakeNeonApi } from "./fake-neon-api.js";
import { parseEnv } from "./parse-env.js";
import { stubCleanNeonEnv } from "./test-utils.js";

beforeEach(() => stubCleanNeonEnv());

function expectType<T>(_value: T): void {
	// Compile-time assertion only.
}

function seededFake(api: FakeNeonApi = new FakeNeonApi()) {
	const projectId = "proj-env";
	api.seedProject({
		project: {
			id: projectId,
			name: "env-test",
			regionId: "aws-us-east-1",
			pgVersion: 17,
		},
		branches: [
			{ branch: { id: "br-main", name: "main", isDefault: true } },
		],
	});
	return { api, projectId };
}

/**
 * A {@link FakeNeonApi} whose Postgres connection host carries an infra cell prefix
 * (`<endpoint>.c-3.<region>.…`), mirroring production. The base fake omits the cell, so this
 * is the only way to exercise the gateway host's cell-routing derivation end to end.
 */
class CellHostFakeNeonApi extends FakeNeonApi {
	override async getConnectionUri(
		projectId: string,
		input: GetConnectionUriInput,
	): Promise<{ uri: string }> {
		const { uri } = await super.getConnectionUri(projectId, input);
		const url = new URL(uri);
		const [endpointLabel, ...rest] = url.hostname.split(".");
		url.hostname = [endpointLabel, "c-3", ...rest].join(".");
		return { uri: url.toString() };
	}
}

/** Seed a single-branch project whose `main` branch carries the given role names. */
function seededFakeWithRoles(roleNames: string[]) {
	const api = new FakeNeonApi();
	const projectId = "proj-env-roles";
	api.seedProject({
		project: {
			id: projectId,
			name: "env-roles-test",
			regionId: "aws-us-east-1",
			pgVersion: 17,
		},
		branches: [
			{
				branch: { id: "br-main", name: "main", isDefault: true },
				roles: roleNames.map((name) => ({ name })),
			},
		],
	});
	return { api, projectId };
}

function seededFakeWithDatabases(
	databases: Array<{ name: string; ownerName?: string }>,
) {
	const api = new FakeNeonApi();
	const projectId = "proj-env-dbs";
	api.seedProject({
		project: {
			id: projectId,
			name: "env-dbs-test",
			regionId: "aws-us-east-1",
			pgVersion: 17,
		},
		branches: [
			{
				branch: { id: "br-main", name: "main", isDefault: true },
				databases,
			},
		],
	});
	return { api, projectId };
}

describe("fetchEnv", () => {
	test("fetches postgres env for selected branch", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({});
		const env = await fetchEnv(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(env.postgres.databaseUrl).toContain("postgresql://");
		expect(env.postgres.databaseUrl).toContain("-pooler");
	});

	test("resolves the branch by name via `branch`", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branch: "main",
		});
		expect(env.branch?.name).toBe("main");
		expect(env.postgres.databaseUrl).toContain("postgresql://");
	});

	test("`branch` (id) wins over the legacy `branchId`", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branch: "main",
			branchId: "br-does-not-exist",
		});
		expect(env.branch?.name).toBe("main");
	});

	test("throws a clear error for an unknown branch name or id", async () => {
		const { api, projectId } = seededFake();
		await expect(
			fetchEnv(defineConfig({}), { api, projectId, branch: "nope" }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});

	test("throws when no branch is provided", async () => {
		const { api, projectId } = seededFake();
		await expect(
			fetchEnv(defineConfig({}), { api, projectId }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});

	test("surfaces the branch name as NEON_BRANCH", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
		});
		// `NEON_BRANCH` mirrors the Functions runtime; uses the branch name (not the id).
		expect(env.branch?.name).toBe("main");
		expect(toEntries(env).NEON_BRANCH).toBe("main");
	});

	test("a branch-only key filter skips unrelated Postgres reads", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			keys: ["NEON_BRANCH"],
		});

		expect(toEntries(env)).toEqual({ NEON_BRANCH: "main" });
		const methods = api.history.map((entry) => entry.method);
		expect(methods).not.toContain("listBranchRoles");
		expect(methods).not.toContain("listBranchDatabases");
		expect(methods).not.toContain("getConnectionUri");
	});

	test("a pooled-URL key filter fetches no direct connection URI", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			keys: ["DATABASE_URL"],
		});

		expect(toEntries(env)).toEqual({
			DATABASE_URL: expect.stringContaining("postgresql://"),
		});
		const connectionCalls = api.history.filter(
			(entry) => entry.method === "getConnectionUri",
		);
		expect(connectionCalls).toHaveLength(1);
		expect(connectionCalls[0]?.args[1]).toMatchObject({ pooled: true });
	});

	test("rejects an incomplete storage credential selection before API reads", async () => {
		const { api, projectId } = seededFake();
		const keys: Array<"AWS_ACCESS_KEY_ID" | "AWS_SECRET_ACCESS_KEY"> = [
			"AWS_ACCESS_KEY_ID",
		];

		await expect(
			fetchEnv(defineConfig({ preview: { buckets: { uploads: {} } } }), {
				api,
				projectId,
				branchId: "br-main",
				keys,
			}),
		).rejects.toThrow(
			"fetchEnv: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be selected together. Pass both in `keys`, or omit both.",
		);
		expect(api.history).toHaveLength(0);
	});

	test("requires auth integration when policy enables auth", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({ auth: true });
		await expect(
			fetchEnv(config, { api, projectId, branchId: "br-main" }),
		).rejects.toMatchObject({ code: ErrorCode.NotFound });
	});

	test("returns the integration base URL from the live snapshot", async () => {
		const { api, projectId } = seededFake();
		await api.enableNeonAuth(projectId, "br-main");
		const config = defineConfig({ auth: true });

		const env = await fetchEnv(config, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(env.auth.baseUrl).toBe(
			`https://api.fake.neon.tech/auth/${projectId}/br-main`,
		);
		expect(env.auth.jwksUrl).toBe(
			`https://api.fake.neon.tech/auth/${projectId}/br-main/.well-known/jwks.json`,
		);
	});

	test("reports an empty base URL when the snapshot omits one", async () => {
		// fetchEnv returns what the API returns and nothing else — no env source to fall back
		// on. Recovering a pre-`base_url` integration's persisted value is the reuse wrapper's
		// job (see reuse-secrets.test.ts), which is the only caller that has the old value.
		const { api, projectId } = seededFake();
		api.seedNeonAuth(projectId, "br-main", {
			projectId: "auth-br-main",
			jwksUrl: "https://example.com/jwks.json",
		});

		const env = await fetchEnv(defineConfig({ auth: true }), {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(env.auth.baseUrl).toBe("");
		// jwks_url is always returned by the snapshot, so it comes from there.
		expect(env.auth.jwksUrl).toBe("https://example.com/jwks.json");
	});

	test("defaults to neondb_owner when Auth/Data API add managed roles", async () => {
		// Enabling auth + dataApi provisions the PostgREST roles next to the owner.
		const { api, projectId } = seededFakeWithRoles([
			"neondb_owner",
			"authenticator",
			"anonymous",
			"authenticated",
		]);
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(env.postgres.databaseUrl).toContain(
			"postgresql://neondb_owner:",
		);
		expect(env.postgres.databaseUrlUnpooled).toContain(
			"postgresql://neondb_owner:",
		);
	});

	test("falls back to the single non-managed role for a custom owner name", async () => {
		const { api, projectId } = seededFakeWithRoles([
			"app_owner",
			"authenticator",
			"anonymous",
			"authenticated",
		]);
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(env.postgres.databaseUrl).toContain("postgresql://app_owner:");
	});

	test("still throws when more than one app role remains", async () => {
		const { api, projectId } = seededFakeWithRoles([
			"owner_a",
			"owner_b",
			"authenticator",
		]);
		await expect(
			fetchEnv(defineConfig({}), { api, projectId, branchId: "br-main" }),
		).rejects.toMatchObject({ code: ErrorCode.AmbiguousBranchAuth });
	});

	test("an explicit roleName still wins over the owner default", async () => {
		const { api, projectId } = seededFakeWithRoles([
			"neondb_owner",
			"authenticator",
		]);
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			roleName: "authenticator",
		});
		expect(env.postgres.databaseUrl).toContain(
			"postgresql://authenticator:",
		);
	});

	test("prefers the default neondb among multiple databases", async () => {
		const { api, projectId } = seededFakeWithDatabases([
			{ name: "my-database" },
			{ name: "neondb" },
		]);
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(env.postgres.databaseUrl).toContain("/neondb?");
	});

	test("uses the sole remaining database when neondb is absent", async () => {
		const { api, projectId } = seededFakeWithDatabases([
			{ name: "my-database" },
		]);
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(env.postgres.databaseUrl).toContain("/my-database?");
	});

	test("throws when several databases and none is neondb", async () => {
		const { api, projectId } = seededFakeWithDatabases([
			{ name: "alpha" },
			{ name: "beta" },
		]);
		await expect(
			fetchEnv(defineConfig({}), { api, projectId, branchId: "br-main" }),
		).rejects.toMatchObject({ code: ErrorCode.AmbiguousBranchAuth });
	});

	test("an explicit databaseName still wins over the auto-pick", async () => {
		const { api, projectId } = seededFakeWithDatabases([
			{ name: "my-database" },
			{ name: "neondb" },
		]);
		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			databaseName: "my-database",
		});
		expect(env.postgres.databaseUrl).toContain("/my-database?");
	});

	test("fetches ready Realtime URL and secret", async () => {
		const { api, projectId } = seededFakeWithDatabases([
			{ name: "app" },
			{ name: "neondb" },
		]);
		api.seedRealtime(
			projectId,
			"br-main",
			{
				enabled: true,
				pending: false,
				invocationUrl: "https://realtime.example.test/v1",
			},
			"nrt_live_1_env-test",
		);

		const env = await fetchEnv(
			defineConfig({ preview: { realtime: true } }),
			{
				api,
				projectId,
				branchId: "br-main",
			},
		);

		expect(env.realtime).toEqual({
			url: "wss://realtime.example.test/v1",
			secret: "nrt_live_1_env-test",
		});
		const entries = toEntries(env);
		expect(entries).toMatchObject({
			NEON_REALTIME_URL: "wss://realtime.example.test/v1",
			NEON_REALTIME_SECRET: "nrt_live_1_env-test",
		});
		expect(entries).not.toHaveProperty("NEON_REALTIME_DATABASE_NAME");
	});

	describe("on a branch whose Realtime secret is turned off", () => {
		/** The API answers 404 for the secret while it is turned off. */
		class SecretOffApi extends FakeNeonApi {
			override async getProjectBranchRealtimeSecret(): Promise<never> {
				throw new PlatformError(
					ErrorCode.NotFound,
					"getProjectBranchRealtimeSecret failed: resource not found on Neon.",
				);
			}
		}

		function secretOffBranch() {
			const { api, projectId } = seededFake(new SecretOffApi());
			api.seedRealtime(projectId, "br-main", {
				enabled: true,
				pending: false,
				invocationUrl: "https://realtime.example.test/v1",
			});
			return { api, projectId, branchId: "br-main" };
		}

		const turnedOff = {
			code: ErrorCode.NotFound,
			message: expect.stringContaining(
				"branch main (br-main) has its Realtime secret turned off, so there is no NEON_REALTIME_SECRET",
			),
		};

		test("fails clearly without a selection, as before", async () => {
			await expect(
				fetchEnv(
					defineConfig({ preview: { realtime: true } }),
					secretOffBranch(),
				),
			).rejects.toMatchObject(turnedOff);
		});

		test("fails clearly when the secret is selected explicitly", async () => {
			await expect(
				fetchEnv(defineConfig({ preview: { realtime: true } }), {
					...secretOffBranch(),
					keys: ["NEON_REALTIME_URL", "NEON_REALTIME_SECRET"],
				}),
			).rejects.toMatchObject(turnedOff);
		});

		test("ignores the CLI's internal options passed to the public fetchEnv", async () => {
			// As an untyped caller could: the options aren't in the public types.
			const options = Object.assign(secretOffBranch(), {
				optionalKeys: ["NEON_REALTIME_SECRET"],
				omitKeys: ["NEON_REALTIME_SECRET"],
			});
			await expect(
				fetchEnv(
					defineConfig({ preview: { realtime: true } }),
					options,
				),
			).rejects.toMatchObject(turnedOff);
		});

		test("works for a selection without the secret", async () => {
			const env = await fetchEnv(
				defineConfig({ preview: { realtime: true } }),
				{ ...secretOffBranch(), keys: ["NEON_REALTIME_URL"] },
			);
			expect(env).toEqual({
				realtime: { url: "wss://realtime.example.test/v1" },
			});
		});

		test("leaves the secret out for the CLI's internal optionalKeys", async () => {
			const env = await fetchEnvKeys(
				defineConfig({ preview: { realtime: true } }),
				{
					...secretOffBranch(),
					optionalKeys: ["NEON_REALTIME_SECRET"],
				},
				null,
			);
			expect(env.realtime).toEqual({
				url: "wss://realtime.example.test/v1",
			});
			expect(toEntries(env)).not.toHaveProperty("NEON_REALTIME_SECRET");
		});

		test("recognizes the 404 from an adapter with its own copy of the package", async () => {
			const { api, projectId } = seededFake(
				new (class extends FakeNeonApi {
					override async getProjectBranchRealtimeSecret(): Promise<never> {
						// Not this realm's PlatformError, so `instanceof` misses it.
						throw Object.assign(
							new Error("resource not found on Neon."),
							{
								code: ErrorCode.NotFound,
							},
						);
					}
				})(),
			);
			api.seedRealtime(projectId, "br-main", {
				enabled: true,
				pending: false,
				invocationUrl: "https://realtime.example.test/v1",
			});
			await expect(
				fetchEnv(defineConfig({ preview: { realtime: true } }), {
					api,
					projectId,
					branchId: "br-main",
				}),
			).rejects.toMatchObject(turnedOff);
		});

		test("still reports other errors reading the secret", async () => {
			const { api, projectId } = seededFake(
				new (class extends FakeNeonApi {
					override async getProjectBranchRealtimeSecret(): Promise<never> {
						throw new PlatformError(
							ErrorCode.Unauthorized,
							"API key rejected",
						);
					}
				})(),
			);
			api.seedRealtime(projectId, "br-main", {
				enabled: true,
				pending: false,
				invocationUrl: "https://realtime.example.test/v1",
			});
			await expect(
				fetchEnv(defineConfig({ preview: { realtime: true } }), {
					api,
					projectId,
					branchId: "br-main",
				}),
			).rejects.toMatchObject({ code: ErrorCode.Unauthorized });
		});
	});

	test("waits for pending Realtime provisioning before reading the secret", async () => {
		vi.useFakeTimers();
		try {
			const base = new FakeNeonApi();
			let reads = 0;
			const api = new (class extends FakeNeonApi {
				override async getProjectBranchRealtime(
					projectId: string,
					branchId: string,
				) {
					reads += 1;
					if (reads === 1) return { enabled: true, pending: true };
					return base.getProjectBranchRealtime(projectId, branchId);
				}

				override async getProjectBranchRealtimeSecret(
					projectId: string,
					branchId: string,
				) {
					return base.getProjectBranchRealtimeSecret(
						projectId,
						branchId,
					);
				}
			})();
			const { projectId } = seededFake(base);
			seededFake(api);
			base.seedRealtime(projectId, "br-main", {
				enabled: true,
				pending: false,
				invocationUrl: "wss://realtime.example.test/v1",
			});

			const resolved = fetchEnv(
				defineConfig({ preview: { realtime: true } }),
				{
					api,
					projectId,
					branchId: "br-main",
				},
			);
			await vi.advanceTimersByTimeAsync(1_000);

			await expect(resolved).resolves.toHaveProperty(
				"realtime.secret",
				"nrt_live_1_test-secret",
			);
			expect(reads).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("errors clearly when policy Realtime is disabled on the branch", async () => {
		const { api, projectId } = seededFake();
		await expect(
			fetchEnv(defineConfig({ preview: { realtime: true } }), {
				api,
				projectId,
				branchId: "br-main",
			}),
		).rejects.toMatchObject({ code: ErrorCode.NotFound });
	});
});

describe("parseEnv", () => {
	test("parses postgres env synchronously (external scope)", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		const env = parseEnv(defineConfig({}));
		expect(env.postgres.databaseUrl).toBe("postgres://pooled");
	});

	test("reads NEON_BRANCH when injected", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_BRANCH", "preview/foo");
		const env = parseEnv(defineConfig({}));
		expect(env.branch?.name).toBe("preview/foo");
	});

	test("omits the branch namespace when NEON_BRANCH is absent (no throw)", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		const env = parseEnv(defineConfig({}));
		expect(env.branch).toBeUndefined();
		expect(env.postgres.databaseUrl).toBe("postgres://pooled");
	});

	test("requires service env when service toggles are statically enabled", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		const config = defineConfig({ auth: true, dataApi: true });

		expect(() => parseEnv(config)).toThrow(
			expect.objectContaining({ code: ErrorCode.EnvNotInjected }),
		);
	});

	test("types auth env from the static toggle and excludes dataApi", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_AUTH_BASE_URL", "https://auth.example.com");
		vi.stubEnv("NEON_AUTH_JWKS_URL", "https://auth.example.com/jwks.json");
		const config = defineConfig({ auth: true });

		const env = parseEnv(config);

		expectType<NeonEnv<typeof config>>(env);
		expectType<NeonAuthEnv>(env.auth);
		// @ts-expect-error auth: true must not imply Data API env.
		env.dataApi;
		expect(env.auth.baseUrl).toBe("https://auth.example.com");
		expect(env.auth.jwksUrl).toBe("https://auth.example.com/jwks.json");
	});

	test("rejects an empty NEON_AUTH_BASE_URL value", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_AUTH_BASE_URL", "");
		vi.stubEnv("NEON_AUTH_JWKS_URL", "https://auth.example.com/jwks.json");

		expect(() => parseEnv(defineConfig({ auth: true }))).toThrow(
			expect.objectContaining({ code: ErrorCode.EnvNotInjected }),
		);
	});

	test("rejects a missing NEON_AUTH_JWKS_URL value", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_AUTH_BASE_URL", "https://auth.example.com");
		// NEON_AUTH_JWKS_URL intentionally unset.

		expect(() => parseEnv(defineConfig({ auth: true }))).toThrow(
			expect.objectContaining({ code: ErrorCode.EnvNotInjected }),
		);
	});

	test("a boolean false / object false toggle yields just postgres", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		const config = defineConfig({
			auth: false,
			dataApi: { enabled: false },
		});
		const env = parseEnv(config);
		// @ts-expect-error disabled toggles must not add the namespace.
		env.auth;
		expect(env.postgres.databaseUrl).toBe("postgres://pooled");
	});

	describe("declared function env", () => {
		const config = defineConfig({
			functions: {
				alpha: {
					name: "Alpha",
					source: "./alpha.ts",
					env: {
						SECRET_A: { value: "read-at-deploy", required: true },
						DSN: { value: undefined, required: "default-branch" },
						GUILD: { value: undefined, required: false },
					},
				},
				beta: {
					name: "Beta",
					source: "./beta.ts",
					env: { SECRET_B: { value: undefined, required: true } },
				},
			},
		});
		const stubBranch = () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		};

		test("reads one function's declared keys while another function's secret is unset", () => {
			stubBranch();
			vi.stubEnv("SECRET_A", "injected");
			vi.stubEnv("SECRET_B", undefined);
			vi.stubEnv("DSN", undefined);
			vi.stubEnv("GUILD", "");
			expect(parseEnv(config, "alpha").function).toEqual({
				SECRET_A: "injected",
			});
			expect(
				parseEnv(config, ["DATABASE_URL"]).postgres.databaseUrl,
			).toBe("postgres://pooled");
		});

		test("reads the deployed key, not value", () => {
			stubBranch();
			vi.stubEnv("SECRET_A", undefined);
			expect(() => parseEnv(config, "alpha")).toThrow(
				'SECRET_A is missing (function "alpha")',
			);
		});

		test("a missing required: true declaration is EnvNotInjected", () => {
			stubBranch();
			vi.stubEnv("SECRET_B", undefined);
			expect(() => parseEnv(config, "beta")).toThrow(
				'SECRET_B is missing (function "beta")',
			);
		});
	});

	describe("function scope", () => {
		const config = defineConfig({
			preview: {
				functions: {
					hello: {
						name: "Hello",
						source: "./hello.ts",
						env: {
							resendApiKey: process.env.NOT_SET ?? "placeholder",
						},
					},
				},
			},
		});

		test("returns the declared function env keys, typed", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			vi.stubEnv("resendApiKey", "re_live_123");

			const env = parseEnv(config, "hello");

			expect(env.function.resendApiKey).toBe("re_live_123");
			// @ts-expect-error only declared keys are present on the function namespace.
			env.function.notDeclared;
		});

		test("throws EnvNotInjected when a declared function env key is missing", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");

			expect(() => parseEnv(config, "hello")).toThrow(
				expect.objectContaining({ code: ErrorCode.EnvNotInjected }),
			);
		});

		test("rejects an unknown function slug at the type level", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			// @ts-expect-error "nope" is not a declared function slug.
			expect(() => parseEnv(config, "nope")).toThrow();
		});

		test("passes through a deliberately empty function env value (present != non-empty)", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			vi.stubEnv("resendApiKey", "");
			const env = parseEnv(config, "hello");
			expect(env.function.resendApiKey).toBe("");
		});

		test("returns an empty function namespace when the function declares no env keys", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			const noEnvConfig = defineConfig({
				preview: {
					functions: { bare: { name: "Bare", source: "./bare.ts" } },
				},
			});
			const env = parseEnv(noEnvConfig, "bare");
			expect(env.function).toEqual({});
		});

		test("a function env key that looks like a URL key still points at deploy upload", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			const colliding = defineConfig({
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							env: { NEON_FUNCTION_TOKEN_BASE_URL: "" },
						},
					},
				},
			});
			expect(() => parseEnv(colliding, "hello")).toThrowError(
				/NEON_FUNCTION_TOKEN_BASE_URL is missing \(function "hello"\)/,
			);
			expect(() => parseEnv(colliding, "hello")).toThrowError(
				/`function` namespace/,
			);
		});

		test("reads the function routing vars into branch", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			vi.stubEnv("NEON_BRANCH", "main");
			vi.stubEnv("NEON_BRANCH_ID", "br-main-123456");
			vi.stubEnv(
				"NEON_FUNCTION_HOST_SUFFIX",
				".compute.c-2.us-east-2.aws.neon.tech",
			);
			expect(parseEnv(config).branch).toEqual({
				name: "main",
				id: "br-main-123456",
				functionHostSuffix: ".compute.c-2.us-east-2.aws.neon.tech",
			});
		});

		test("function scope still includes branch secrets (auth) when enabled", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			vi.stubEnv("NEON_AUTH_BASE_URL", "https://auth.example.com");
			vi.stubEnv(
				"NEON_AUTH_JWKS_URL",
				"https://auth.example.com/jwks.json",
			);
			vi.stubEnv("resendApiKey", "re_live_123");
			const authConfig = defineConfig({
				auth: true,
				preview: {
					functions: {
						hello: {
							name: "Hello",
							source: "./hello.ts",
							env: { resendApiKey: "" },
						},
					},
				},
			});
			const env = parseEnv(authConfig, "hello");
			expect(env.auth.baseUrl).toBe("https://auth.example.com");
			expect(env.auth.jwksUrl).toBe("https://auth.example.com/jwks.json");
			expect(env.function.resendApiKey).toBe("re_live_123");
		});
	});

	test("external scope has no function namespace (type-level)", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		const env = parseEnv(defineConfig({}));
		// @ts-expect-error external scope must not expose the function namespace.
		env.function;
		expect(env.postgres.databaseUrl).toBe("postgres://pooled");
	});

	test("a present-but-empty object toggle (`auth: {}`) enables the namespace", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_AUTH_BASE_URL", "https://auth.example.com");
		vi.stubEnv("NEON_AUTH_JWKS_URL", "https://auth.example.com/jwks.json");
		const env = parseEnv(defineConfig({ auth: {} }));
		expect(env.auth.baseUrl).toBe("https://auth.example.com");
		expect(env.auth.jwksUrl).toBe("https://auth.example.com/jwks.json");
	});

	test("`dataApi: { enabled: true }` enables the data API namespace", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_DATA_API_URL", "https://data.example.com");
		// `authProvider: "external"` so the toggle stands alone (a `"neon"` Data API
		// requires Neon Auth — covered by the config package's validation tests).
		const env = parseEnv(
			defineConfig({
				dataApi: {
					enabled: true,
					authProvider: "external",
					jwksUrl: "https://idp.example.com/.well-known/jwks.json",
				},
			}),
		);
		expect(env.dataApi.url).toBe("https://data.example.com");
	});

	test("reads Realtime env only when the static policy enables it", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_REALTIME_URL", "wss://realtime.example.test/v1");
		vi.stubEnv("NEON_REALTIME_SECRET", "nrt_live_1_parse-test");

		const env = parseEnv(defineConfig({ preview: { realtime: true } }));
		expect(env.realtime).toEqual({
			url: "wss://realtime.example.test/v1",
			secret: "nrt_live_1_parse-test",
		});
		const disabled = parseEnv(
			defineConfig({ preview: { realtime: false } }),
		);
		// @ts-expect-error disabled Realtime must not add its namespace.
		disabled.realtime;
	});

	test.each([
		["unset", undefined, "NEON_REALTIME_SECRET is missing"],
		["empty", "", "NEON_REALTIME_SECRET must not be empty"],
	])("still requires the Realtime secret (%s), selected or not", (_, secret, issue) => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_REALTIME_URL", "wss://realtime.example.test/v1");
		if (secret !== undefined) vi.stubEnv("NEON_REALTIME_SECRET", secret);

		const config = defineConfig({ preview: { realtime: true } });
		expect(() => parseEnv(config)).toThrowError(issue);
		expect(() => parseEnv(config, ["NEON_REALTIME_SECRET"])).toThrowError(
			issue,
		);
		// A branch whose secret is off selects its keys without it.
		expect(parseEnv(config, ["NEON_REALTIME_URL"])).toEqual({
			realtime: { url: "wss://realtime.example.test/v1" },
		});
	});

	describe("key filter", () => {
		test("narrows a namespace to only the selected key", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			const env = parseEnv(defineConfig({}), ["DATABASE_URL"]);
			expect(env.postgres.databaseUrl).toBe("postgres://pooled");
			// Only the selected key survives — the unpooled URL is filtered out.
			expect("databaseUrlUnpooled" in env.postgres).toBe(false);
		});

		test("returns selected keys across multiple namespaces", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
			vi.stubEnv("NEON_AUTH_BASE_URL", "https://auth.example.com");
			vi.stubEnv("NEON_AUTH_JWKS_URL", "https://auth.example.com/jwks");
			const env = parseEnv(defineConfig({ auth: true }), [
				"DATABASE_URL",
				"NEON_AUTH_BASE_URL",
			]);
			expect(env.postgres.databaseUrl).toBe("postgres://pooled");
			expect(env.auth.baseUrl).toBe("https://auth.example.com");
			// Unselected keys are absent from their kept namespaces.
			expect("jwksUrl" in env.auth).toBe(false);
		});

		test("does not enforce vars the policy enables but the filter omits", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			// auth is enabled in the policy, but NEON_AUTH_* is unset — filtering to just
			// DATABASE_URL must not throw over the auth vars we never asked for.
			const env = parseEnv(defineConfig({ auth: true }), [
				"DATABASE_URL",
			]);
			expect(env.postgres.databaseUrl).toBe("postgres://pooled");
			expect("auth" in env).toBe(false);
		});

		test("throws EnvNotInjected listing only the missing selected keys", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			// DATABASE_URL_UNPOOLED is unset; selecting it must throw and name it.
			expect(() =>
				parseEnv(defineConfig({}), [
					"DATABASE_URL",
					"DATABASE_URL_UNPOOLED",
				]),
			).toThrowError(/DATABASE_URL_UNPOOLED is missing/);
		});

		test("rejects a selected-but-empty value", () => {
			vi.stubEnv("DATABASE_URL", "");
			expect(() => parseEnv(defineConfig({}), ["DATABASE_URL"])).toThrow(
				expect.objectContaining({ code: ErrorCode.EnvNotInjected }),
			);
		});

		test("an empty selection returns an empty object", () => {
			vi.stubEnv("DATABASE_URL", "postgres://pooled");
			expect(parseEnv(defineConfig({}), [])).toEqual({});
		});
	});

	test("projects env object to process env keys", () => {
		const pairs = toEntries({
			postgres: { databaseUrl: "a", databaseUrlUnpooled: "b" },
		});
		expect(pairs.DATABASE_URL).toBe("a");
		expect(pairs.DATABASE_URL_UNPOOLED).toBe("b");
	});

	test("projects the auth namespace (base + jwks URLs) to process env keys", () => {
		const config = defineConfig({ auth: true });
		const env: NeonEnv<typeof config> = {
			postgres: { databaseUrl: "a", databaseUrlUnpooled: "b" },
			auth: {
				baseUrl: "https://auth.example.com",
				jwksUrl: "https://auth.example.com/jwks.json",
			},
		};
		const pairs = toEntries(env);
		expect(pairs.NEON_AUTH_BASE_URL).toBe("https://auth.example.com");
		expect(pairs.NEON_AUTH_JWKS_URL).toBe(
			"https://auth.example.com/jwks.json",
		);
	});
});

describe("branch storage + AI Gateway (Preview)", () => {
	const callsTo = (api: FakeNeonApi, method: string) =>
		api.history.filter((h) => h.method === method).length;
	const lastCreateScopes = (api: FakeNeonApi): unknown => {
		const calls = api.history.filter(
			(h) => h.method === "createCredential",
		);
		const last = calls[calls.length - 1];
		return (last?.args[2] as { scopes?: unknown } | undefined)?.scopes;
	};

	test("no Preview feature: never touches credentials or storage endpoints", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(defineConfig({ auth: false }), {
			api,
			projectId,
			branchId: "br-main",
		});
		expect("storage" in env).toBe(false);
		expect("aiGateway" in env).toBe(false);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "getProjectBranchStorage")).toBe(0);
	});

	test("buckets policy reveals the storage default + reads storage, surfacing the AWS storage env", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			preview: { buckets: { uploads: { access: "public_read" } } },
		});
		const env = await fetchEnv(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(1);
		expect(callsTo(api, "getProjectBranchStorage")).toBe(1);
		expect(env.storage.secretAccessKey).toHaveLength(64);
		expect(env.storage.accessKeyId).toContain("-fake-");
		expect(env.storage.endpoint).toContain("storage");
		expect(env.storage.region).toBe("us-east-1");
		expect("aiGateway" in env).toBe(false);
	});

	test("reads branch storage alongside the Postgres reads", async () => {
		const { api, projectId } = seededFake();
		let releaseRoles: () => void = () => undefined;
		const rolesGate = new Promise<void>((resolve) => {
			releaseRoles = resolve;
		});
		const listRoles = api.listBranchRoles.bind(api);
		api.listBranchRoles = async (...args) => {
			await rolesGate;
			return listRoles(...args);
		};

		const env = fetchEnv(
			defineConfig({ preview: { buckets: { uploads: {} } } }),
			{ api, projectId, branchId: "br-main" },
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(callsTo(api, "getProjectBranchStorage")).toBe(1);
		releaseRoles();
		await expect(env).resolves.toMatchObject({
			storage: { region: "us-east-1" },
		});
	});

	test("reports a Postgres read error over a storage read error that came first", async () => {
		const { api, projectId } = seededFake();
		api.getProjectBranchStorage = () =>
			Promise.reject(new Error("storage failed"));
		api.listBranchDatabases = () =>
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("databases failed")), 10),
			);

		await expect(
			fetchEnv(defineConfig({ preview: { buckets: { uploads: {} } } }), {
				api,
				projectId,
				branchId: "br-main",
			}),
		).rejects.toThrow("databases failed");
	});

	test("reveals the storage and AI Gateway defaults together", async () => {
		const { api, projectId } = seededFake();
		let inFlight = 0;
		let maxInFlight = 0;
		const reveal = api.revealCredential.bind(api);
		api.revealCredential = async (...args) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight -= 1;
			return reveal(...args);
		};

		await fetchEnv(
			defineConfig({
				preview: { buckets: { uploads: {} }, aiGateway: true },
			}),
			{ api, projectId, branchId: "br-main" },
		);

		expect(callsTo(api, "revealCredential")).toBe(2);
		expect(maxInFlight).toBe(2);
	});

	test("reports the storage reveal error when both reveals fail", async () => {
		const { api, projectId } = seededFake();
		const live = await api.listCredentials(projectId, "br-main");
		const storageToken = live.find((c) =>
			c.scopes.includes("storage:read"),
		)?.tokenId;
		api.revealCredential = (_projectId, _branchId, tokenId) =>
			tokenId === storageToken
				? new Promise((_, reject) =>
						setTimeout(
							() => reject(new Error("storage reveal failed")),
							10,
						),
					)
				: Promise.reject(new Error("gateway reveal failed"));

		await expect(
			fetchEnv(
				defineConfig({
					preview: { buckets: { uploads: {} }, aiGateway: true },
				}),
				{ api, projectId, branchId: "br-main" },
			),
		).rejects.toThrow("storage reveal failed");
	});

	test("leaves no unhandled rejection when the storage reveal fails before the gateway reveal", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const { api, projectId } = seededFake();
			const live = await api.listCredentials(projectId, "br-main");
			const storageToken = live.find((c) =>
				c.scopes.includes("storage:read"),
			)?.tokenId;
			api.revealCredential = (_projectId, _branchId, tokenId) =>
				tokenId === storageToken
					? Promise.reject(new Error("storage reveal failed"))
					: new Promise((_, reject) =>
							setTimeout(
								() =>
									reject(new Error("gateway reveal failed")),
								10,
							),
						);

			await expect(
				fetchEnv(
					defineConfig({
						preview: { buckets: { uploads: {} }, aiGateway: true },
					}),
					{ api, projectId, branchId: "br-main" },
				),
			).rejects.toThrow("storage reveal failed");
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("aiGateway policy surfaces the Neon AI Gateway env (token + bare base URL)", async () => {
		const { api, projectId } = seededFake();
		const env = await fetchEnv(
			defineConfig({ preview: { aiGateway: true } }),
			{
				api,
				projectId,
				branchId: "br-main",
				apiHost: "https://console-stage.neon.build/api/v2",
			},
		);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(1);
		// AI Gateway needs no S3 connection info.
		expect(callsTo(api, "getProjectBranchStorage")).toBe(0);
		expect(env.aiGateway.apiKey).toMatch(/^nt_live_/);
		// Bare branch-scoped gateway host derived from the branch connection URI, NOT the API
		// origin — the provider appends the /ai-gateway/<dialect>/… routes itself.
		expect(env.aiGateway.baseUrl).toBe(
			"https://br-main-api.ai.aws-us-east-1.fake.neon.tech",
		);
		expect("storage" in env).toBe(false);
	});

	test("preserves the infra cell prefix (c-N.) from the connection host", async () => {
		// Production connection hosts carry a cell segment (`ep-x.c-3.<region>.…`). The gateway
		// is cell-routed, so that `c-3.` prefix must survive into the gateway host — dropping it
		// (the previous behavior) yields a host that resolves to the wrong cell or not at all.
		const api = new CellHostFakeNeonApi();
		const projectId = "proj-cell";
		api.seedProject({
			project: {
				id: projectId,
				name: "cell-test",
				regionId: "aws-us-east-2",
				pgVersion: 17,
			},
			branches: [
				{ branch: { id: "br-cell", name: "main", isDefault: true } },
			],
		});

		const env = await fetchEnv(
			defineConfig({ preview: { aiGateway: true } }),
			{ api, projectId, branchId: "br-cell" },
		);

		expect(env.aiGateway.baseUrl).toBe(
			"https://br-cell-api.ai.c-3.aws-us-east-2.fake.neon.tech",
		);
		// The emitted `NEON_AI_GATEWAY_BASE_URL` must carry the cell too.
		expect(toEntries(env).NEON_AI_GATEWAY_BASE_URL).toBe(
			"https://br-cell-api.ai.c-3.aws-us-east-2.fake.neon.tech",
		);
	});

	test("functions ride along on the credential's scopes but never mint alone", async () => {
		const { api, projectId } = seededFake();
		api.seedFunction(projectId, "br-main", {
			id: "fn-hello",
			slug: "hello",
			name: "h",
			invocationUrl: "https://br-main-hello.compute.fake.neon.tech/",
		});
		// functions-only: no credential, no storage read.
		const fnOnly = await fetchEnv(
			defineConfig({
				preview: {
					functions: { hello: { name: "h", source: "./h.ts" } },
				},
			}),
			{ api, projectId, branchId: "br-main" },
		);
		expect("storage" in fnOnly).toBe(false);
		expect("aiGateway" in fnOnly).toBe(false);
		expect(fnOnly.branch?.functionHostSuffix).toBe(
			".compute.aws-us-east-1.fake.neon.tech",
		);
		expect(callsTo(api, "createCredential")).toBe(0);

		// buckets + functions: reveal the storage default; do not mint just to add
		// functions:invoke.
		await fetchEnv(
			defineConfig({
				preview: {
					buckets: { uploads: {} },
					functions: { hello: { name: "h", source: "./h.ts" } },
				},
			}),
			{ api, projectId, branchId: "br-main" },
		);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(lastCreateScopes(api)).toBeUndefined();
	});

	test("keys: selecting only non-secret storage vars mints no credential", async () => {
		// The mechanism the reuse wrapper is built on. Endpoint and region are branch metadata,
		// so a caller that already holds valid secrets can refresh them without spending a
		// credential — which is what makes reuse possible at all.
		const { api, projectId } = seededFake();

		const env = await fetchEnv(
			defineConfig({ preview: { buckets: { uploads: {} } } }),
			{
				api,
				projectId,
				branchId: "br-main",
				keys: ["AWS_ENDPOINT_URL_S3", "AWS_REGION"],
			},
		);

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "getProjectBranchStorage")).toBe(1);
		expect(env.storage.endpoint).toContain("storage");
		expect(env.storage.region).toBe("us-east-1");
		// The secrets weren't asked for, so they aren't there.
		expect("accessKeyId" in env.storage).toBe(false);
		expect(toEntries(env)).toEqual({
			AWS_ENDPOINT_URL_S3: env.storage.endpoint,
			AWS_REGION: "us-east-1",
		});
	});

	test("keys: selecting a secret var does mint, and drops the vars not asked for", async () => {
		const { api, projectId } = seededFake();

		const env = await fetchEnv(
			defineConfig({
				preview: { buckets: { uploads: {} }, aiGateway: true },
			}),
			{
				api,
				projectId,
				branchId: "br-main",
				keys: ["NEON_AI_GATEWAY_TOKEN", "DATABASE_URL"],
			},
		);

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(1);
		// Storage wasn't selected at all, so its endpoint was never read.
		expect(callsTo(api, "getProjectBranchStorage")).toBe(0);
		expect(env.aiGateway.apiKey).toMatch(/^nt_live_/);
		expect(Object.keys(toEntries(env)).sort()).toEqual([
			"DATABASE_URL",
			"NEON_AI_GATEWAY_TOKEN",
		]);
	});

	test("throws when buckets are declared but storage is not enabled on the branch", async () => {
		const { api, projectId } = seededFake();
		api.seedStorageDisabled(projectId, "br-main");
		await expect(
			fetchEnv(defineConfig({ preview: { buckets: { uploads: {} } } }), {
				api,
				projectId,
				branchId: "br-main",
			}),
		).rejects.toMatchObject({ code: ErrorCode.NotFound });
		// The branch's storage settings are read before the credential is resolved, so a
		// resolve that cannot succeed never spends a credential on the way to failing.
		expect(callsTo(api, "createCredential")).toBe(0);
	});

	test("parseEnv reads injected storage env (sync, no network)", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("AWS_ACCESS_KEY_ID", "abc123");
		vi.stubEnv("AWS_SECRET_ACCESS_KEY", "s".repeat(64));
		vi.stubEnv("AWS_ENDPOINT_URL_S3", "https://br.storage.neon.build");
		vi.stubEnv("AWS_REGION", "us-east-2");
		const env = parseEnv(
			defineConfig({ preview: { buckets: { uploads: {} } } }),
		);
		expect(env.storage.accessKeyId).toBe("abc123");
		expect(env.storage.endpoint).toBe("https://br.storage.neon.build");
		expect(env.storage.region).toBe("us-east-2");
	});

	test("parseEnv reads injected AI Gateway env", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		vi.stubEnv("NEON_AI_GATEWAY_TOKEN", "nt_live_abc_def");
		vi.stubEnv("NEON_AI_GATEWAY_BASE_URL", "https://x.neon.build");
		const env = parseEnv(defineConfig({ preview: { aiGateway: true } }));
		expect(env.aiGateway.apiKey).toBe("nt_live_abc_def");
		expect(env.aiGateway.baseUrl).toBe("https://x.neon.build");
	});

	test("parseEnv throws EnvNotInjected listing missing storage vars", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		expect(() =>
			parseEnv(defineConfig({ preview: { buckets: { uploads: {} } } })),
		).toThrowError(/AWS_ACCESS_KEY_ID is missing/);
	});

	test("parseEnv ignores storage/aiGateway for a non-Preview policy", () => {
		vi.stubEnv("DATABASE_URL", "postgres://pooled");
		vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://direct");
		const env = parseEnv(defineConfig({}));
		expect("storage" in env).toBe(false);
		expect("aiGateway" in env).toBe(false);
	});

	test("toEntries projects storage to AWS_* and aiGateway to NEON_AI_GATEWAY_*", () => {
		const config = defineConfig({
			preview: { buckets: { uploads: {} }, aiGateway: true },
		});
		const env: NeonEnv<typeof config> = {
			postgres: { databaseUrl: "a", databaseUrlUnpooled: "b" },
			storage: {
				accessKeyId: "akid",
				secretAccessKey: "secret",
				endpoint: "https://br.storage.neon.build",
				region: "us-east-2",
			},
			aiGateway: {
				apiKey: "nt_live_x_y",
				baseUrl: "https://x.neon.build",
			},
		};
		const pairs = toEntries(env);
		expect(pairs.AWS_ACCESS_KEY_ID).toBe("akid");
		expect(pairs.AWS_SECRET_ACCESS_KEY).toBe("secret");
		expect(pairs.AWS_ENDPOINT_URL_S3).toBe("https://br.storage.neon.build");
		expect(pairs.AWS_REGION).toBe("us-east-2");
		// Neon-branded vars only (no OpenAI projection): the token plus the bare branch
		// gateway host (no path) — the @neon/ai-sdk-provider appends the
		// /ai-gateway/<dialect>/… routes itself.
		expect(pairs.NEON_AI_GATEWAY_TOKEN).toBe("nt_live_x_y");
		expect(pairs.NEON_AI_GATEWAY_BASE_URL).toBe("https://x.neon.build");
		// The OpenAI SDK vars are no longer emitted.
		expect(pairs.OPENAI_API_KEY).toBeUndefined();
		expect(pairs.OPENAI_BASE_URL).toBeUndefined();
	});
});

describe("function host suffix", () => {
	const suffix = ".compute.aws-us-east-1.fake.neon.tech";
	const helloPolicy = defineConfig({
		preview: {
			functions: {
				hello: { name: "Hello", source: "./hello.ts" },
			},
		},
	});
	const calls = (api: FakeNeonApi, method: string) =>
		api.history.filter((h) => h.method === method).length;

	test("a policy that declares functions gets the branch id and suffix", async () => {
		const { api, projectId } = seededFake();

		const env = await fetchEnv(helloPolicy, {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(env.branch).toEqual({
			name: "main",
			id: "br-main",
			functionHostSuffix: suffix,
		});
		expect(toEntries(env)).toMatchObject({
			NEON_BRANCH_ID: "br-main",
			NEON_FUNCTION_HOST_SUFFIX: suffix,
		});
		expect(calls(api, "listEndpoints")).toBe(0);
	});

	test("a policy without functions gets the branch id but no suffix", async () => {
		const { api, projectId } = seededFake();

		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
		});

		expect(env.branch).toEqual({ name: "main", id: "br-main" });
	});

	test("the public fetchEnv ignores the CLI's internal `always`", async () => {
		const { api, projectId } = seededFake();
		// As an untyped caller could: the option isn't in the public types.
		const options = Object.assign(
			{ api, projectId, branchId: "br-main" },
			{ functionHostSuffix: "always" },
		);

		const env = await fetchEnv(defineConfig({}), options);

		expect(env.branch).toEqual({ name: "main", id: "br-main" });
	});

	test("`always` adds the suffix without declared functions", async () => {
		const { api, projectId } = seededFake();

		const env = await fetchEnvKeys(
			defineConfig({}),
			{
				api,
				projectId,
				branchId: "br-main",
				functionHostSuffix: "always",
			},
			null,
		);

		expect(env.branch?.functionHostSuffix).toBe(suffix);
	});

	test("preserves the infra cell prefix (c-N.) of the connection host", async () => {
		const api = new CellHostFakeNeonApi();
		const projectId = "proj-cell";
		api.seedProject({
			project: {
				id: projectId,
				name: "cell-test",
				regionId: "aws-us-east-2",
				pgVersion: 17,
			},
			branches: [
				{ branch: { id: "br-cell", name: "main", isDefault: true } },
			],
		});

		const env = await fetchEnv(helloPolicy, {
			api,
			projectId,
			branchId: "br-cell",
		});

		expect(env.branch?.functionHostSuffix).toBe(
			".compute.c-3.aws-us-east-2.fake.neon.tech",
		);
	});

	test("a selected suffix reads the compute endpoint, not a connection string", async () => {
		const { api, projectId } = seededFake();

		const env = await fetchEnv(defineConfig({}), {
			api,
			projectId,
			branchId: "br-main",
			keys: ["NEON_BRANCH_ID", "NEON_FUNCTION_HOST_SUFFIX"],
		});

		expect(env).toEqual({
			branch: { id: "br-main", functionHostSuffix: suffix },
		});
		expect(calls(api, "listEndpoints")).toBe(1);
		expect(calls(api, "getConnectionUri")).toBe(0);
		expect(calls(api, "listBranchRoles")).toBe(0);
	});

	test("fails loudly when the branch has no compute endpoint", async () => {
		const { api, projectId } = seededFake();
		api.listEndpoints = async () => [];

		await expect(
			fetchEnv(defineConfig({}), {
				api,
				projectId,
				branchId: "br-main",
				keys: ["NEON_FUNCTION_HOST_SUFFIX"],
			}),
		).rejects.toMatchObject({
			code: ErrorCode.NotFound,
			message: expect.stringContaining("has no compute endpoint"),
		});
	});
});
