import { defineConfig, ErrorCode, PlatformError } from "@neon/config/v1";
import { fetchEnvReusingSecrets } from "@neon-internals/env-core/reuse-secrets";
import { beforeEach, describe, expect, test } from "vitest";
import { FakeNeonApi } from "./fake-neon-api.js";
import { stubCleanNeonEnv } from "./test-utils.js";

beforeEach(() => stubCleanNeonEnv());

function seededFake() {
	const api = new FakeNeonApi();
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

function mintFallbackFake() {
	const seeded = seededFake();
	seeded.api.clearBranchCredentials(seeded.projectId, "br-main");
	return seeded;
}

const seedDefaults = async (api: FakeNeonApi, projectId: string) => {
	await api.createCredential(projectId, "br-main", {
		name: "Default object storage credential",
		scopes: ["storage:read", "storage:write"],
		principalType: "user",
	});
	await api.createCredential(projectId, "br-main", {
		name: "Default AI gateway credential",
		scopes: ["ai_gateway:invoke"],
		principalType: "user",
	});
};

const callsTo = (api: FakeNeonApi, method: string) =>
	api.history.filter((h) => h.method === method).length;

const storagePolicy = defineConfig({ preview: { buckets: { uploads: {} } } });
const gatewayPolicy = defineConfig({ preview: { aiGateway: true } });
const bothPolicy = defineConfig({
	preview: { buckets: { uploads: {} }, aiGateway: true },
});

describe("fetchEnvReusingSecrets", () => {
	test("replaces a .env.example placeholder with a real credential", async () => {
		const { api, projectId } = seededFake();

		const { vars, credential } = await fetchEnvReusingSecrets(
			gatewayPolicy,
			{
				api,
				projectId,
				branch: "main",
				env: { NEON_AI_GATEWAY_TOKEN: "nt_live_..." },
			},
		);

		expect(vars.NEON_AI_GATEWAY_TOKEN).not.toBe("nt_live_...");
		expect(vars.NEON_AI_GATEWAY_TOKEN).toMatch(/^nt_live_\w+_/);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(1);
		expect(credential).toEqual({
			keys: ["NEON_AI_GATEWAY_TOKEN"],
			fresh: ["NEON_AI_GATEWAY_TOKEN"],
			created: [],
		});
	});

	test("keeps a credential that is still live and sufficiently scoped", async () => {
		const { api, projectId } = seededFake();
		const first = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
		});

		const second = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
			env: { ...process.env, ...first.vars },
		});

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(2);
		expect(callsTo(api, "revokeCredential")).toBe(0);
		expect(second.vars.AWS_ACCESS_KEY_ID).toBe(
			first.vars.AWS_ACCESS_KEY_ID,
		);
		expect(second.vars.AWS_SECRET_ACCESS_KEY).toBe(
			first.vars.AWS_SECRET_ACCESS_KEY,
		);
		expect(second.credential).toEqual({
			keys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
			fresh: [],
			created: [],
		});
		expect(second.vars.AWS_ENDPOINT_URL_S3).toBe(
			first.vars.AWS_ENDPOINT_URL_S3,
		);
	});

	test("replaces a credential revoked out from under the env source", async () => {
		const { api, projectId } = seededFake();
		const first = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
		});
		const tokenId = first.vars.AWS_ACCESS_KEY_ID as string;
		await api.revokeCredential(projectId, "br-main", tokenId);

		const second = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
			env: { ...process.env, ...first.vars },
		});

		expect(second.vars.AWS_ACCESS_KEY_ID).not.toBe(tokenId);
		expect(second.credential.fresh).not.toEqual([]);
		expect(callsTo(api, "createCredential")).toBe(1);
	});

	test("reveals the gateway default when the branch gains a feature, without revoking storage", async () => {
		const { api, projectId } = seededFake();
		const storageOnly = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
		});

		const widened = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: { ...process.env, ...storageOnly.vars },
		});

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(widened.vars.AWS_ACCESS_KEY_ID).toBe(
			storageOnly.vars.AWS_ACCESS_KEY_ID,
		);
		expect(widened.vars.NEON_AI_GATEWAY_TOKEN).toMatch(/^nt_live_/);
		expect(widened.credential).toEqual({
			keys: [
				"AWS_ACCESS_KEY_ID",
				"AWS_SECRET_ACCESS_KEY",
				"NEON_AI_GATEWAY_TOKEN",
			],
			fresh: ["NEON_AI_GATEWAY_TOKEN"],
			created: [],
		});
		const live = await api.listCredentials(projectId, "br-main");
		expect(live.map((c) => c.name).sort()).toEqual([
			"Default AI gateway credential",
			"Default object storage credential",
		]);
	});

	test("does not revoke the storage default when the branch switches to gateway-only", async () => {
		const { api, projectId } = seededFake();
		const storageOnly = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
		});

		const gatewayOnly = await fetchEnvReusingSecrets(gatewayPolicy, {
			api,
			projectId,
			branch: "main",
			env: { ...process.env, ...storageOnly.vars },
		});

		expect(gatewayOnly.credential).toEqual({
			keys: ["NEON_AI_GATEWAY_TOKEN"],
			fresh: ["NEON_AI_GATEWAY_TOKEN"],
			created: [],
		});
		const live = await api.listCredentials(projectId, "br-main");
		expect(
			live.find((c) => c.name === "Default object storage credential"),
		).toBeDefined();
		expect(
			live.find((c) => c.name === "Default AI gateway credential")
				?.scopes,
		).toEqual(["ai_gateway:invoke"]);
	});

	test("re-reveals a default when only one secret half is persisted", async () => {
		const { api, projectId } = seededFake();
		const both = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
		});

		const storageOnly = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
			env: { AWS_ACCESS_KEY_ID: both.vars.AWS_ACCESS_KEY_ID },
		});

		expect(storageOnly.credential.fresh).not.toEqual([]);
		expect(callsTo(api, "revokeCredential")).toBe(0);
		expect(storageOnly.vars.AWS_ACCESS_KEY_ID).toBe(
			both.vars.AWS_ACCESS_KEY_ID,
		);
	});

	test("never revokes a credential this tool did not issue", async () => {
		const { api, projectId } = seededFake();
		const foreign = await api.createCredential(projectId, "br-main", {
			scopes: ["storage:read"],
			principalType: "user",
			name: "minted-by-hand",
		});

		const result = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
			env: {
				AWS_ACCESS_KEY_ID: foreign.tokenId,
				AWS_SECRET_ACCESS_KEY: foreign.s3SecretAccessKey,
			},
		});

		expect(result.credential.fresh).not.toEqual([]);
		expect(callsTo(api, "revokeCredential")).toBe(0);
		expect(callsTo(api, "createCredential")).toBe(1);
		expect(result.vars.AWS_ACCESS_KEY_ID).not.toBe(foreign.tokenId);
		const live = await api.listCredentials(projectId, "br-main");
		expect(live.map((c) => c.tokenId)).toContain(foreign.tokenId);
	});

	test("keeps storage and gateway halves that name their respective defaults", async () => {
		const { api, projectId } = seededFake();
		const a = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
		});
		const mixed = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: {
				AWS_ACCESS_KEY_ID: a.vars.AWS_ACCESS_KEY_ID,
				AWS_SECRET_ACCESS_KEY: a.vars.AWS_SECRET_ACCESS_KEY,
				NEON_AI_GATEWAY_TOKEN: a.vars.NEON_AI_GATEWAY_TOKEN,
			},
		});

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(mixed.vars.AWS_ACCESS_KEY_ID).toBe(a.vars.AWS_ACCESS_KEY_ID);
		expect(mixed.vars.NEON_AI_GATEWAY_TOKEN).toBe(
			a.vars.NEON_AI_GATEWAY_TOKEN,
		);
		expect(mixed.credential.fresh).toEqual([]);
		expect(a.vars.AWS_ACCESS_KEY_ID).not.toBe(
			// The two defaults are distinct credentials.
			a.vars.NEON_AI_GATEWAY_TOKEN.match(/^nt_live_([^_]+)_/)?.[1],
		);
	});

	test.each([
		["no credential-backed key", defineConfig({})],
		["a credential-backed key", storagePolicy],
	])("lists the project's branches once with %s", async (_, policy) => {
		const { api, projectId } = seededFake();

		await fetchEnvReusingSecrets(policy, {
			api,
			projectId,
			branch: "main",
		});

		expect(callsTo(api, "listBranches")).toBe(1);
	});

	test("touches no credential endpoint when the policy enables neither feature", async () => {
		const { api, projectId } = seededFake();

		const { vars, credential } = await fetchEnvReusingSecrets(
			defineConfig({}),
			{ api, projectId, branch: "main" },
		);

		expect(callsTo(api, "listCredentials")).toBe(0);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(0);
		expect(credential).toEqual({
			keys: [],
			fresh: [],
			created: [],
		});
		expect(vars.DATABASE_URL).toContain("postgresql://");
		expect(vars.NEON_BRANCH).toBe("main");
	});

	test("reveals and reuses only the selected gateway secret", async () => {
		const { api, projectId } = seededFake();
		const first = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			keys: ["NEON_AI_GATEWAY_TOKEN"],
		});

		expect(Object.keys(first.vars)).toEqual(["NEON_AI_GATEWAY_TOKEN"]);
		expect(first.vars.NEON_AI_GATEWAY_TOKEN).toMatch(/^nt_live_/);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(1);

		const second = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			keys: ["NEON_AI_GATEWAY_TOKEN"],
			env: { ...process.env, ...first.vars },
		});

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(second.vars).toEqual(first.vars);
		expect(second.credential).toEqual({
			keys: ["NEON_AI_GATEWAY_TOKEN"],
			fresh: [],
			created: [],
		});
	});

	test("does not mint a credential when only a non-secret gateway variable is selected", async () => {
		const { api, projectId } = seededFake();

		const { vars, credential } = await fetchEnvReusingSecrets(
			gatewayPolicy,
			{
				api,
				projectId,
				branch: "main",
				keys: ["NEON_AI_GATEWAY_BASE_URL"],
			},
		);

		expect(vars).toEqual({
			NEON_AI_GATEWAY_BASE_URL:
				"https://br-main-api.ai.aws-us-east-1.fake.neon.tech",
		});
		expect(callsTo(api, "listCredentials")).toBe(0);
		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(0);
		expect(credential).toEqual({
			keys: [],
			fresh: [],
			created: [],
		});
	});

	test("does not widen a credential for a selected non-secret variable", async () => {
		const { api, projectId } = seededFake();

		await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			keys: [
				"AWS_ACCESS_KEY_ID",
				"AWS_SECRET_ACCESS_KEY",
				"NEON_AI_GATEWAY_BASE_URL",
			],
		});

		expect(callsTo(api, "createCredential")).toBe(0);
		expect(callsTo(api, "revealCredential")).toBe(1);
	});

	test("lists defaults on a first run rather than minting", async () => {
		const { api, projectId } = seededFake();

		await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
		});

		expect(callsTo(api, "listCredentials")).toBe(1);
		expect(callsTo(api, "revealCredential")).toBe(1);
		expect(callsTo(api, "createCredential")).toBe(0);
	});

	test("keeps the credentials the caller holds when platform defaults appear", async () => {
		const { api, projectId } = mintFallbackFake();
		const { vars: saved } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: {},
		});
		await seedDefaults(api, projectId);

		const { vars, credential } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: saved,
		});

		expect(vars).toEqual(saved);
		expect(credential.fresh).toEqual([]);
		expect(callsTo(api, "revokeCredential")).toBe(0);
	});

	test("picks up the secret of a rotated credential, whose id stays the same", async () => {
		const { api, projectId } = seededFake();
		const { vars: saved } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: {},
		});
		const reveal = api.revealCredential.bind(api);
		api.revealCredential = async (...args) => {
			const revealed = await reveal(...args);
			return {
				tokenId: revealed.tokenId,
				apiToken: `${revealed.apiToken}-rotated`,
				s3SecretAccessKey: `${revealed.s3SecretAccessKey}-rotated`,
			};
		};

		const { vars, credential } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: saved,
		});

		expect(vars.AWS_ACCESS_KEY_ID).toBe(saved.AWS_ACCESS_KEY_ID);
		expect(vars.AWS_SECRET_ACCESS_KEY).toBe(
			`${saved.AWS_SECRET_ACCESS_KEY}-rotated`,
		);
		expect(vars.NEON_AI_GATEWAY_TOKEN).toBe(
			`${saved.NEON_AI_GATEWAY_TOKEN}-rotated`,
		);
		expect(credential).toEqual({
			keys: [
				"AWS_ACCESS_KEY_ID",
				"AWS_SECRET_ACCESS_KEY",
				"NEON_AI_GATEWAY_TOKEN",
			],
			fresh: ["AWS_SECRET_ACCESS_KEY", "NEON_AI_GATEWAY_TOKEN"],
			created: [],
		});
	});

	test("keeps saved secrets that Neon can no longer show", async () => {
		const { api, projectId } = seededFake();
		const { vars: saved } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: {},
		});
		api.revealCredential = async () => {
			throw new PlatformError(ErrorCode.Conflict, "secret unavailable");
		};

		const { vars } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: saved,
		});

		expect(vars).toEqual(saved);
		expect(callsTo(api, "createCredential")).toBe(0);
	});

	test("reads the credential an earlier call created instead of creating one per env source", async () => {
		const { api, projectId } = mintFallbackFake();
		const pullFresh = () =>
			fetchEnvReusingSecrets(bothPolicy, {
				api,
				projectId,
				branch: "main",
				env: {},
			});

		const first = await pullFresh();
		const second = await pullFresh();

		expect(first.credential.created).toEqual([
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"NEON_AI_GATEWAY_TOKEN",
		]);
		expect(second.credential.created).toEqual([]);
		expect(second.vars).toEqual(first.vars);
		expect(callsTo(api, "createCredential")).toBe(1);
	});

	test("reads a listed credential that was created under another branch's name, as an inherited one is", async () => {
		const { api, projectId } = mintFallbackFake();
		const inherited = await api.createCredential(projectId, "br-main", {
			name: "neon-env parent",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});

		const { vars, credential } = await fetchEnvReusingSecrets(
			storagePolicy,
			{ api, projectId, branch: "main", env: {} },
		);

		expect(vars.AWS_ACCESS_KEY_ID).toBe(inherited.tokenId);
		expect(credential.created).toEqual([]);
	});

	test("creates a credential when Neon can no longer show the existing ones", async () => {
		const { api, projectId } = seededFake();
		const unreadable = new Set(
			(await api.listCredentials(projectId, "br-main")).map(
				(c) => c.tokenId,
			),
		);
		const reveal = api.revealCredential.bind(api);
		api.revealCredential = async (project, branch, tokenId) => {
			if (unreadable.has(tokenId)) {
				throw new PlatformError(
					ErrorCode.Conflict,
					"secret unavailable",
				);
			}
			return await reveal(project, branch, tokenId);
		};
		const pullFresh = () =>
			fetchEnvReusingSecrets(storagePolicy, {
				api,
				projectId,
				branch: "main",
				env: {},
			});

		const first = await pullFresh();
		const second = await pullFresh();

		expect(first.credential.created).toEqual([
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
		]);
		expect(second.vars.AWS_ACCESS_KEY_ID).toBe(
			first.vars.AWS_ACCESS_KEY_ID,
		);
		expect(callsTo(api, "createCredential")).toBe(1);
	});

	test("uses the credential of the saved gateway token for storage instead of creating one", async () => {
		const { api, projectId } = mintFallbackFake();
		const own = await api.createCredential(projectId, "br-main", {
			name: "app",
			scopes: ["storage:read", "storage:write", "ai_gateway:invoke"],
			principalType: "user",
		});

		const { vars, credential } = await fetchEnvReusingSecrets(bothPolicy, {
			api,
			projectId,
			branch: "main",
			env: { NEON_AI_GATEWAY_TOKEN: own.apiToken },
		});

		expect(vars.AWS_ACCESS_KEY_ID).toBe(own.tokenId);
		expect(vars.NEON_AI_GATEWAY_TOKEN).toBe(own.apiToken);
		expect(credential.created).toEqual([]);
	});

	test("tries the credentials of earlier calls newest first until one can be read", async () => {
		const { api, projectId } = mintFallbackFake();
		const create = (name: string) =>
			api.createCredential(projectId, "br-main", {
				name,
				scopes: ["storage:read", "storage:write"],
				principalType: "user",
			});
		const readable = await create("neon-env main");
		const withheld = await create("neon-env main");
		const list = api.listCredentials.bind(api);
		api.listCredentials = async (...args) =>
			(await list(...args)).map((meta) => ({
				...meta,
				createdAt:
					meta.tokenId === withheld.tokenId
						? "2026-02-02T00:00:00Z"
						: "2026-02-01T00:00:00Z",
			}));
		const reveal = api.revealCredential.bind(api);
		api.revealCredential = async (project, branch, tokenId) => {
			if (tokenId === withheld.tokenId) {
				throw new PlatformError(ErrorCode.Conflict, "unavailable");
			}
			return await reveal(project, branch, tokenId);
		};

		const { vars, credential } = await fetchEnvReusingSecrets(
			storagePolicy,
			{ api, projectId, branch: "main", env: {} },
		);

		expect(vars.AWS_ACCESS_KEY_ID).toBe(readable.tokenId);
		expect(credential.created).toEqual([]);
	});

	test("moves on from a credential that Neon manages and won't show", async () => {
		const { api, projectId } = seededFake();
		const managed = await api.createCredential(projectId, "br-main", {
			name: "managed",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});
		const reveal = api.revealCredential.bind(api);
		api.revealCredential = async (project, branch, tokenId) => {
			if (tokenId === managed.tokenId) {
				throw new PlatformError(ErrorCode.Forbidden, "HTTP 403", {
					details: {
						status: 403,
						neonCode: "AIGW_CREDENTIAL_NEON_MANAGED",
					},
				});
			}
			return await reveal(project, branch, tokenId);
		};

		const { vars, credential } = await fetchEnvReusingSecrets(
			storagePolicy,
			{
				api,
				projectId,
				branch: "main",
				env: { AWS_ACCESS_KEY_ID: managed.tokenId },
			},
		);

		expect(vars.AWS_ACCESS_KEY_ID).not.toBe(managed.tokenId);
		expect(vars.AWS_SECRET_ACCESS_KEY).toBeTruthy();
		expect(credential.created).toEqual([]);
	});

	test("reads a credential that both services share once", async () => {
		const { api, projectId } = mintFallbackFake();
		const call = () =>
			fetchEnvReusingSecrets(bothPolicy, {
				api,
				projectId,
				branch: "main",
				env: {},
			});
		await call();
		await call();

		expect(callsTo(api, "revealCredential")).toBe(1);
	});

	test("never pairs the key id of one source with the secret of another", async () => {
		const { api, projectId } = mintFallbackFake();
		const own = await api.createCredential(projectId, "br-main", {
			name: "app",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});
		api.revealCredential = async () => {
			throw new PlatformError(ErrorCode.Conflict, "secret unavailable");
		};
		const resolve = (env: NodeJS.ProcessEnv[]) =>
			fetchEnvReusingSecrets(storagePolicy, {
				api,
				projectId,
				branch: "main",
				env,
			});

		const mixed = await resolve([
			{ AWS_ACCESS_KEY_ID: own.tokenId },
			{ AWS_ACCESS_KEY_ID: "other", AWS_SECRET_ACCESS_KEY: "of-other" },
		]);
		expect(mixed.vars.AWS_SECRET_ACCESS_KEY).not.toBe("of-other");

		const later = await resolve([
			{ AWS_ACCESS_KEY_ID: "stale", AWS_SECRET_ACCESS_KEY: "stale" },
			{ AWS_ACCESS_KEY_ID: own.tokenId, AWS_SECRET_ACCESS_KEY: "own" },
		]);
		expect(later.vars).toMatchObject({
			AWS_ACCESS_KEY_ID: own.tokenId,
			AWS_SECRET_ACCESS_KEY: "own",
		});
	});

	test("surfaces any other failure to read a credential instead of creating one", async () => {
		const { api, projectId } = seededFake();
		api.revealCredential = async () => {
			throw new PlatformError(ErrorCode.ServerError, "HTTP 503");
		};

		await expect(
			fetchEnvReusingSecrets(storagePolicy, {
				api,
				projectId,
				branch: "main",
				env: {},
			}),
		).rejects.toThrow("HTTP 503");
		expect(callsTo(api, "createCredential")).toBe(0);
	});

	test("mints when the branch has no platform defaults", async () => {
		const { api, projectId } = mintFallbackFake();
		const first = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
		});
		expect(callsTo(api, "createCredential")).toBe(1);
		expect(first.credential.fresh).not.toEqual([]);

		const second = await fetchEnvReusingSecrets(storagePolicy, {
			api,
			projectId,
			branch: "main",
			env: { ...process.env, ...first.vars },
		});
		expect(callsTo(api, "createCredential")).toBe(1);
		expect(second.credential.fresh).toEqual([]);
	});

	test("keeps a persisted Auth base URL the integration can no longer report", async () => {
		const { api, projectId } = seededFake();
		api.seedNeonAuth(projectId, "br-main", {
			projectId: "auth-br-main",
			jwksUrl: "https://example.com/jwks.json",
		});

		const { vars } = await fetchEnvReusingSecrets(
			defineConfig({ auth: true }),
			{
				api,
				projectId,
				branch: "main",
				env: { NEON_AUTH_BASE_URL: "https://auth.example.com" },
			},
		);

		expect(vars.NEON_AUTH_BASE_URL).toBe("https://auth.example.com");
		expect(vars.NEON_AUTH_JWKS_URL).toBe("https://example.com/jwks.json");
	});

	test("`always` emits the function host suffix when a credential is revealed", async () => {
		const { api, projectId } = seededFake();

		const { vars } = await fetchEnvReusingSecrets(gatewayPolicy, {
			api,
			projectId,
			branch: "main",
			functionHostSuffix: "always",
		});

		expect(vars.NEON_FUNCTION_HOST_SUFFIX).toBe(
			".compute.aws-us-east-1.fake.neon.tech",
		);
		expect(vars.NEON_AI_GATEWAY_TOKEN).toMatch(/^nt_live_/);
		expect(callsTo(api, "createCredential")).toBe(0);
	});

	test("reusing a gateway token keeps the function host suffix", async () => {
		const { api, projectId } = seededFake();

		const first = await fetchEnvReusingSecrets(gatewayPolicy, {
			api,
			projectId,
			branch: "main",
			functionHostSuffix: "always",
		});
		const second = await fetchEnvReusingSecrets(gatewayPolicy, {
			api,
			projectId,
			branch: "main",
			functionHostSuffix: "always",
			env: { ...process.env, ...first.vars },
		});

		expect(second.credential.fresh).toEqual([]);
		expect(second.vars.NEON_FUNCTION_HOST_SUFFIX).toBe(
			".compute.aws-us-east-1.fake.neon.tech",
		);
	});

	test("selected branch keys resolve when the policy declares no functions", async () => {
		const { api, projectId } = seededFake();

		const { vars } = await fetchEnvReusingSecrets(defineConfig({}), {
			api,
			projectId,
			branch: "main",
			keys: ["NEON_BRANCH_ID", "NEON_FUNCTION_HOST_SUFFIX"],
		});

		expect(vars).toEqual({
			NEON_BRANCH_ID: "br-main",
			NEON_FUNCTION_HOST_SUFFIX: ".compute.aws-us-east-1.fake.neon.tech",
		});
	});
});
