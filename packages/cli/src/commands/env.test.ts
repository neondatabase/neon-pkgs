import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CreateCredentialInput,
	GetConnectionUriInput,
	HookEnv,
	NeonApi,
	NeonAuthSnapshot,
	NeonBranchSnapshot,
	NeonBranchStorageSnapshot,
	NeonBucketSnapshot,
	NeonCredentialMeta,
	NeonCredentialReveal,
	NeonCredentialSecret,
	NeonDataApiSnapshot,
	NeonDatabaseSnapshot,
	NeonEndpointSnapshot,
	NeonFunctionDeploymentSnapshot,
	NeonFunctionSnapshot,
	NeonProjectSnapshot,
	NeonRealtimeSecret,
	NeonRealtimeSnapshot,
	NeonRoleSnapshot,
	NeonTriggerSnapshot,
} from "@neon/config";
import { ErrorCode, PlatformError } from "@neon/config";
import { functionBaseUrl } from "@neon/env";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yargs from "yargs/yargs";

import { clearAuthContext, setAuthContext } from "../auth_context.js";
import { writeClaimableCredentials } from "../claimable/state.js";
import { resolveDevEnv } from "../dev/env.js";
import { readEnvFile } from "../env_file.js";
import { matchErrorCode } from "../errors.js";
import { withTestUserinfo } from "../test_utils/connection_uri.js";
import { applyCmd } from "./config.js";
import { devEnvContext, planFunctionsToUnits } from "./dev.js";
import {
	type AutoPullResult,
	autoPullEnvAfterPin,
	builder,
	type EnvPullProps,
	type PullOutcome,
	pull,
} from "./env.js";

const PROJECT_ID = "patient-art-12345";
const BRANCH_ID = "br-snowy-frost-12345";
const BRANCH_NAME = "main";
const POOLED_DATABASE_URL = withTestUserinfo(
	`postgresql://${BRANCH_ID}-pooler.fake.neon.tech/neondb?sslmode=require`,
	"neondb_owner",
);

type FakeOverrides = {
	getNeonAuth?: NeonApi["getNeonAuth"];
	getNeonDataApi?: NeonApi["getNeonDataApi"];
	getProjectBranchRealtime?: NeonApi["getProjectBranchRealtime"];
	getProjectBranchRealtimeSecret?: NeonApi["getProjectBranchRealtimeSecret"];
	listBranchFunctions?: NeonApi["listBranchFunctions"];
	getConnectionUri?: NeonApi["getConnectionUri"];
};

/**
 * Minimal {@link NeonApi} for one project + default branch, with the methods `pullConfig`
 * and `fetchEnv` exercise (env-pull's tier-2 path). Auth defaults to off; override to test
 * the NEON_AUTH_BASE_URL pull.
 */
class FakeNeonApi implements NeonApi {
	credentialCreateCalls = 0;
	functions: NeonFunctionSnapshot[] = [];

	constructor(private readonly overrides: FakeOverrides = {}) {}

	async listProjects(): Promise<NeonProjectSnapshot[]> {
		throw new Error("not implemented");
	}
	async getProject(projectId: string): Promise<NeonProjectSnapshot> {
		return {
			id: projectId,
			name: "p",
			regionId: "aws-us-east-1",
			pgVersion: 17,
		};
	}
	async createProject(): Promise<NeonProjectSnapshot> {
		throw new Error("not implemented");
	}
	async updateProject(): Promise<NeonProjectSnapshot> {
		throw new Error("not implemented");
	}
	async listBranches(): Promise<NeonBranchSnapshot[]> {
		return [
			{
				id: BRANCH_ID,
				name: BRANCH_NAME,
				isDefault: true,
				protected: false,
			},
		];
	}
	async createBranch(): Promise<{
		branch: NeonBranchSnapshot;
		endpoints: NeonEndpointSnapshot[];
	}> {
		throw new Error("not implemented");
	}
	async updateBranch(): Promise<NeonBranchSnapshot> {
		throw new Error("not implemented");
	}
	async listEndpoints(): Promise<NeonEndpointSnapshot[]> {
		return [
			{
				id: "ep-1",
				host: "ep-1.fake.neon.tech",
				branchId: BRANCH_ID,
				type: "read_write",
				autoscalingLimitMinCu: 0.25,
				autoscalingLimitMaxCu: 0.25,
				suspendTimeout: "5m",
			},
		];
	}
	async updateEndpoint(): Promise<NeonEndpointSnapshot> {
		throw new Error("not implemented");
	}
	async listBranchRoles(
		projectId: string,
		branchId: string,
	): Promise<NeonRoleSnapshot[]> {
		void projectId;
		return [{ name: "neondb_owner", branchId, protected: false }];
	}
	async listBranchDatabases(
		projectId: string,
		branchId: string,
	): Promise<NeonDatabaseSnapshot[]> {
		void projectId;
		return [{ name: "neondb", branchId, ownerName: "neondb_owner" }];
	}
	async getConnectionUri(
		projectId: string,
		input: GetConnectionUriInput,
	): Promise<{ uri: string }> {
		if (this.overrides.getConnectionUri) {
			return this.overrides.getConnectionUri(projectId, input);
		}
		const host = input.pooled
			? `${BRANCH_ID}-pooler.fake.neon.tech`
			: `${BRANCH_ID}.fake.neon.tech`;
		return {
			uri: withTestUserinfo(
				`postgresql://${host}/${input.databaseName}?sslmode=require`,
				input.roleName,
			),
		};
	}
	async getNeonAuth(
		projectId: string,
		branchId: string,
	): Promise<NeonAuthSnapshot | null> {
		if (this.overrides.getNeonAuth) {
			return this.overrides.getNeonAuth(projectId, branchId);
		}
		return null;
	}
	async enableNeonAuth(): Promise<NeonAuthSnapshot> {
		throw new Error("not implemented");
	}
	async getNeonDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<NeonDataApiSnapshot | null> {
		if (this.overrides.getNeonDataApi) {
			return this.overrides.getNeonDataApi(
				projectId,
				branchId,
				databaseName,
			);
		}
		return null;
	}
	async enableProjectBranchDataApi(): Promise<NeonDataApiSnapshot> {
		throw new Error("not implemented");
	}
	async updateProjectBranchDataApi(): Promise<NeonDataApiSnapshot> {
		throw new Error("not implemented");
	}
	async deleteProjectBranchDataApi(): Promise<void> {}
	async getProjectBranchRealtime(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSnapshot> {
		if (this.overrides.getProjectBranchRealtime) {
			return this.overrides.getProjectBranchRealtime(projectId, branchId);
		}
		return { enabled: false, pending: false };
	}
	async getProjectBranchRealtimeSecret(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSecret> {
		if (this.overrides.getProjectBranchRealtimeSecret) {
			return this.overrides.getProjectBranchRealtimeSecret(
				projectId,
				branchId,
			);
		}
		return { secret: "nrt_live_1_cli-test", pending: false };
	}
	async listBranchBuckets(): Promise<NeonBucketSnapshot[]> {
		return [];
	}
	async createBranchBucket(): Promise<NeonBucketSnapshot> {
		throw new Error("not implemented");
	}
	async deleteBranchBucket(): Promise<void> {
		throw new Error("not implemented");
	}
	async listBranchFunctions(
		projectId: string,
		branchId: string,
	): Promise<NeonFunctionSnapshot[]> {
		if (this.overrides.listBranchFunctions) {
			return this.overrides.listBranchFunctions(projectId, branchId);
		}
		return this.functions;
	}
	async deleteBranchFunction(): Promise<void> {
		throw new Error("not implemented");
	}
	async deployBranchFunction(): Promise<NeonFunctionDeploymentSnapshot> {
		throw new Error("not implemented");
	}
	async listBranchTriggers(): Promise<NeonTriggerSnapshot[]> {
		return [];
	}
	async createBranchTrigger(): Promise<NeonTriggerSnapshot> {
		throw new Error("not implemented");
	}
	async updateBranchTrigger(): Promise<NeonTriggerSnapshot> {
		throw new Error("not implemented");
	}
	async deleteBranchTrigger(): Promise<void> {
		throw new Error("not implemented");
	}
	async getAiGatewayEnabled(): Promise<boolean> {
		return false;
	}
	async enableAiGateway(): Promise<void> {
		throw new Error("not implemented");
	}
	async disableAiGateway(): Promise<void> {
		throw new Error("not implemented");
	}
	async createCredential(
		_projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): Promise<NeonCredentialSecret> {
		this.credentialCreateCalls += 1;
		return {
			tokenId: "cred-fake-0000",
			tokenIdShort: "credfake0000",
			apiToken: "nt_live_credfake0000_secret",
			s3SecretAccessKey: "s3secret".padEnd(64, "0"),
			scopes: input.scopes,
			branchId,
			createdAt: "2026-01-01T00:00:00Z",
		};
	}
	async listCredentials(): Promise<NeonCredentialMeta[]> {
		return [];
	}
	async revealCredential(
		_projectId: string,
		_branchId: string,
		_tokenId: string,
	): Promise<NeonCredentialReveal> {
		throw new Error("not implemented");
	}
	async revokeCredential(
		_projectId: string,
		_branchId: string,
		_tokenId: string,
	): Promise<void> {
		return;
	}
	async getProjectBranchStorage(
		_projectId: string,
		branchId: string,
	): Promise<NeonBranchStorageSnapshot | null> {
		return {
			s3Endpoint: `https://${branchId}.storage.fake.neon.tech`,
			region: "us-east-1",
			forcePathStyle: true,
		};
	}
}

const LIVE_AUTH = {
	projectId: "auth-project",
	jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
	baseUrl: "https://auth.fake.neon.tech",
};

/**
 * A branch with object storage enabled (one bucket), so env-pull's tier-2 path (`pullConfig`
 * -> `fetchEnv`) resolves the branch credential and emits the `AWS_*` storage vars. Keeps a
 * real credential store, because `env pull` verifies persisted secrets against the branch's
 * live credentials — a stubbed-out empty list would make every pull look like a first pull.
 */
class StorageNeonApi extends FakeNeonApi {
	readonly credentials: NeonCredentialMeta[] = [];
	createCalls = 0;

	override async listBranchBuckets(): Promise<NeonBucketSnapshot[]> {
		return [{ name: "assets", accessLevel: "private" }];
	}
	override async createCredential(
		_projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): Promise<NeonCredentialSecret> {
		this.createCalls += 1;
		const tokenIdShort = `credfake000${this.createCalls}`;
		const named = input.name !== undefined ? { name: input.name } : {};
		this.credentials.push({
			tokenId: `cred-fake-000${this.createCalls}`,
			tokenIdShort,
			...named,
			scopes: input.scopes,
			principalType: input.principalType,
			branchId,
			createdAt: "2026-01-01T00:00:00Z",
		});
		return {
			tokenId: `cred-fake-000${this.createCalls}`,
			tokenIdShort,
			...named,
			apiToken: `nt_live_${tokenIdShort}_secret`,
			s3SecretAccessKey: `s3secret${this.createCalls}`.padEnd(64, "0"),
			scopes: input.scopes,
			branchId,
			createdAt: "2026-01-01T00:00:00Z",
		};
	}
	override async listCredentials(): Promise<NeonCredentialMeta[]> {
		return this.credentials.filter((c) => c.revokedAt === undefined);
	}
	override async revealCredential(
		_projectId: string,
		_branchId: string,
		tokenId: string,
	): Promise<NeonCredentialReveal> {
		const found = this.credentials.findIndex((c) => c.tokenId === tokenId);
		const meta = this.credentials[found];
		if (!meta) throw new Error(`unknown credential ${tokenId}`);
		return {
			tokenId,
			apiToken: `nt_live_${meta.tokenIdShort}_secret`,
			s3SecretAccessKey: `s3secret${found + 1}`.padEnd(64, "0"),
		};
	}
	override async revokeCredential(
		_projectId: string,
		_branchId: string,
		tokenId: string,
	): Promise<void> {
		for (const cred of this.credentials) {
			if (cred.tokenId === tokenId)
				cred.revokedAt = "2026-01-02T00:00:00Z";
		}
	}
}

const STORAGE_DEFAULT_TOKEN_ID = "cred-storage-default";
const STORAGE_DEFAULT_SHORT = "storagedef01";
const GATEWAY_DEFAULT_TOKEN_ID = "cred-gateway-default";
const GATEWAY_DEFAULT_SHORT = "gatewaydef01";

/**
 * A branch that already has the platform default credentials, which is the production
 * shape in regions with Object Storage and the AI Gateway. `env pull` must reveal those
 * rather than minting a combined `neon-env ${branch}` credential.
 */
class DefaultCredsNeonApi extends FakeNeonApi {
	revealCalls = 0;
	createCalls = 0;
	readonly credentials: NeonCredentialMeta[] = [
		{
			tokenId: STORAGE_DEFAULT_TOKEN_ID,
			tokenIdShort: STORAGE_DEFAULT_SHORT,
			name: "Default object storage credential",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
			branchId: BRANCH_ID,
			createdAt: "2026-01-01T00:00:00Z",
		},
		{
			tokenId: GATEWAY_DEFAULT_TOKEN_ID,
			tokenIdShort: GATEWAY_DEFAULT_SHORT,
			name: "Default AI gateway credential",
			scopes: ["ai_gateway:invoke"],
			principalType: "user",
			branchId: BRANCH_ID,
			createdAt: "2026-01-01T00:00:00Z",
		},
	];

	override async listBranchBuckets(): Promise<NeonBucketSnapshot[]> {
		return [{ name: "assets", accessLevel: "private" }];
	}

	override async listCredentials(): Promise<NeonCredentialMeta[]> {
		return this.credentials.filter((c) => c.revokedAt === undefined);
	}

	override async revealCredential(
		_projectId: string,
		_branchId: string,
		tokenId: string,
	): Promise<NeonCredentialReveal> {
		this.revealCalls += 1;
		const found = this.credentials.find(
			(c) => c.tokenId === tokenId && c.revokedAt === undefined,
		);
		if (found === undefined) {
			throw new Error(`unknown credential ${tokenId}`);
		}
		return {
			tokenId,
			apiToken: `nt_live_${found.tokenIdShort}_secret`,
			s3SecretAccessKey: `s3secret-${found.tokenIdShort}`.padEnd(64, "0"),
		};
	}

	override async createCredential(
		_projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): Promise<NeonCredentialSecret> {
		this.createCalls += 1;
		return super.createCredential(_projectId, branchId, input);
	}

	override async revokeCredential(
		_projectId: string,
		_branchId: string,
		tokenId: string,
	): Promise<void> {
		for (const cred of this.credentials) {
			if (cred.tokenId === tokenId) {
				cred.revokedAt = "2026-01-02T00:00:00Z";
			}
		}
	}
}

/** Capture what the command wrote to stderr for the duration of `run`. */
const captureLog = async (run: () => Promise<void>): Promise<string> => {
	const chunks: string[] = [];
	const stderr = vi
		.spyOn(process.stderr, "write")
		.mockImplementation((chunk: string | Uint8Array) => {
			chunks.push(String(chunk));
			return true;
		});
	try {
		await run();
	} finally {
		stderr.mockRestore();
	}
	return chunks.join("");
};

/** Stand-in for the neonctl Api client; only branch resolution is exercised. */
const fakeApiClient = {
	listProjectBranches: async () => ({
		data: {
			branches: [{ id: BRANCH_ID, name: BRANCH_NAME, default: true }],
		},
	}),
};

const baseProps = (api: FakeNeonApi, cwd: string): EnvPullProps => ({
	apiClient: fakeApiClient as never,
	apiKey: "",
	apiHost: "https://console.neon.tech/api/v2",
	contextFile: "",
	output: "table",
	projectId: PROJECT_ID,
	branch: BRANCH_NAME,
	cwd,
	runtimeApi: api,
});

describe("env pull", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-pull-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it.each([
		["the branch read-back", {}],
		[
			"the branch read-back with the implied AI Gateway",
			{ implyAiGateway: true },
		],
	])("lists the project's branches once to resolve %s", async (_, opts) => {
		let branchListings = 0;
		const api = new (class extends FakeNeonApi {
			override async listBranches(): Promise<NeonBranchSnapshot[]> {
				branchListings += 1;
				return super.listBranches();
			}
		})();

		await pull(baseProps(api, cwd), opts);

		expect(readFileSync(join(cwd, ".env.local"), "utf8")).toMatch(
			/^DATABASE_URL=/m,
		);
		expect(branchListings).toBe(1);
	});

	it("reports on stderr and writes nothing to stdout, which callers keep for JSON and YAML", async () => {
		const written: string[] = [];
		const stdout = vi
			.spyOn(process.stdout, "write")
			.mockImplementation((chunk: string | Uint8Array) => {
				written.push(String(chunk));
				return true;
			});
		let logged: string;
		try {
			logged = await captureLog(() =>
				pull(baseProps(new FakeNeonApi(), cwd)).then(() => undefined),
			);
		} finally {
			stdout.mockRestore();
		}
		expect(written.join("")).toBe("");
		expect(logged).toContain("Pulled 5 Neon variables into .env.local");
	});

	it("names the branch once, in the summary heading, when announcing", async () => {
		const logged = stripAnsi(
			await captureLog(() =>
				pull(baseProps(new FakeNeonApi(), cwd), {
					announce: true,
				}).then(() => undefined),
			),
		);
		expect(logged.split("\n")[0]).toBe(
			`Pulled 5 Neon variables into .env.local from branch ${BRANCH_NAME} (${BRANCH_ID})`,
		);
		expect(logged.split(BRANCH_ID)).toHaveLength(2);
	});

	it("writes Neon vars into .env.local when no .env exists", async () => {
		await pull(baseProps(new FakeNeonApi(), cwd));

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).toMatch(/^DATABASE_URL_UNPOOLED=/m);
		expect(content).toContain("-pooler.fake.neon.tech");
		// Auth is off by default, so NEON_AUTH_BASE_URL is not written.
		expect(content).not.toContain("NEON_AUTH_BASE_URL");
	});

	it("includes NEON_AUTH_BASE_URL when the branch has Auth enabled", async () => {
		// A neon.ts that enables auth, plus a branch that actually has the integration.
		writeFileSync(join(cwd, "neon.ts"), "export default { auth: {} };\n");
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
		});

		await pull(baseProps(api, cwd));

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(
			/^NEON_AUTH_BASE_URL=https:\/\/auth\.fake\.neon\.tech$/m,
		);
	});

	it("includes Realtime vars when live branch read-back reports it enabled", async () => {
		const api = new FakeNeonApi({
			getProjectBranchRealtime: async () => ({
				enabled: true,
				pending: false,
				invocationUrl: "https://realtime.fake.neon.tech/v1",
			}),
			getProjectBranchRealtimeSecret: async () => ({
				secret: "nrt_live_1_bare-pull",
				pending: false,
			}),
		});

		await pull(baseProps(api, cwd));

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env).toMatchObject({
			NEON_REALTIME_URL: "https://realtime.fake.neon.tech/v1",
			NEON_REALTIME_SECRET: "nrt_live_1_bare-pull",
		});
		expect(env).not.toHaveProperty("NEON_REALTIME_DATABASE_NAME");
	});

	it("updates an existing .env in place, preserving other keys", async () => {
		writeFileSync(
			join(cwd, ".env"),
			"# app\nAPP_NAME=demo\nDATABASE_URL=postgres://stale\n",
		);

		await pull(baseProps(new FakeNeonApi(), cwd));

		// Existing .env is used (not .env.local) and unrelated keys survive.
		const content = readFileSync(join(cwd, ".env"), "utf8");
		expect(content).toContain("# app");
		expect(content).toContain("APP_NAME=demo");
		expect(content).toContain("-pooler.fake.neon.tech");
		expect(content).not.toContain("postgres://stale");
	});

	it("writes to an explicit --file", async () => {
		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			file: ".env.preview",
		});
		const content = readFileSync(join(cwd, ".env.preview"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
	});

	it("prunes stale NEON_AUTH_* / NEON_DATA_API_* left from a prior project (Auth/Data API off)", async () => {
		// A .env.local carried over from a project/branch that *had* Auth + the Data API
		// enabled. The current branch (FakeNeonApi default) has neither, so a pull must drop the
		// now-stale vars instead of leaving credentials for features that aren't enabled.
		writeFileSync(
			join(cwd, ".env.local"),
			[
				"APP_NAME=demo",
				"DATABASE_URL=postgres://stale",
				"NEON_AUTH_BASE_URL=https://stale.neonauth.example/db/auth",
				"NEON_AUTH_JWKS_URL=https://stale.neonauth.example/db/auth/.well-known/jwks.json",
				"NEON_DATA_API_URL=https://stale.apirest.example/db/rest/v1",
				"NEON_REALTIME_URL=wss://stale.realtime.example/v1",
				"NEON_REALTIME_SECRET=nrt_live_1_stale",
				"",
			].join("\n"),
		);

		const result = await pull(baseProps(new FakeNeonApi(), cwd));

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		// The user's own line and the (refreshed) Postgres URLs survive…
		expect(content).toContain("APP_NAME=demo");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).not.toContain("postgres://stale");
		// …but the stale Auth / Data API vars are gone.
		expect(content).not.toContain("NEON_AUTH_BASE_URL");
		expect(content).not.toContain("NEON_AUTH_JWKS_URL");
		expect(content).not.toContain("NEON_DATA_API_URL");
		expect(content).not.toContain("NEON_REALTIME_URL");
		expect(content).not.toContain("NEON_REALTIME_SECRET");
		expect(result.status).toBe("written");
		if (result.status === "written") {
			expect(result.written).toContain("DATABASE_URL");
		}
	});

	it("gitignores a dotenv file it creates (it holds live branch credentials)", async () => {
		await pull(baseProps(new FakeNeonApi(), cwd));

		expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(
			".env.local\n",
		);
	});

	it("gitignores an explicit --file target too", async () => {
		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			file: ".env.preview",
		});

		expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(
			".env.preview\n",
		);
	});

	it("does not add a redundant entry when a glob already covers the file", async () => {
		writeFileSync(join(cwd, ".gitignore"), "node_modules\n.env*\n");

		await pull(baseProps(new FakeNeonApi(), cwd));

		expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(
			"node_modules\n.env*\n",
		);
	});

	it("leaves .gitignore alone when the dotenv file already existed", async () => {
		// Only a file *we* create is scaffolded: re-adding the entry on every pull would fight a
		// user who deliberately un-ignored a dotenv file they want to commit.
		writeFileSync(join(cwd, ".env"), "APP_NAME=demo\n");

		await pull(baseProps(new FakeNeonApi(), cwd));

		expect(existsSync(join(cwd, ".gitignore"))).toBe(false);
	});

	it("replaces credential secrets that name no live credential on the branch", async () => {
		// The reported bug: copy a `.env.example` whose secrets are placeholders, run `pull`,
		// and the placeholders survived — reported as "Pulled" while quietly keeping their
		// example values. A pull exists to leave a working `.env` behind, so a secret it cannot
		// verify against this branch is replaced rather than echoed back.
		const api = new StorageNeonApi();
		writeFileSync(
			join(cwd, ".env"),
			[
				"AWS_ACCESS_KEY_ID=nak_live_...",
				"AWS_SECRET_ACCESS_KEY=your-secret-here",
				"",
			].join("\n"),
		);

		const logged = await captureLog(async () => {
			await pull(baseProps(api, cwd));
		});

		const content = readFileSync(join(cwd, ".env"), "utf8");
		expect(content).toContain("AWS_ACCESS_KEY_ID=cred-fake-0001");
		expect(content).not.toContain("nak_live_...");
		expect(content).not.toContain("your-secret-here");
		// The placeholder named no credential, so there was nothing of ours to revoke.
		expect(api.credentials.filter((c) => c.revokedAt).length).toBe(0);
		// And the user is told which values are new, so they can update anything holding the old ones.
		expect(logged).toContain("* new credential, created by this pull");
		expect(logged).toContain("AWS_ACCESS_KEY_ID*");
	});

	it("does not mint a second credential when the pulled one still verifies", async () => {
		// The other half of the fix: verification must not become a rotation on every run. The
		// values a pull writes have to survive the next pull, or `env pull` would issue a
		// credential per invocation and change the user's keys under them each time.
		const api = new StorageNeonApi();

		await pull(baseProps(api, cwd));
		const afterFirst = readFileSync(join(cwd, ".env.local"), "utf8");
		await pull(baseProps(api, cwd));

		expect(api.createCalls).toBe(1);
		expect(readFileSync(join(cwd, ".env.local"), "utf8")).toBe(afterFirst);
	});

	it("reveals the platform storage default instead of minting", async () => {
		const api = new DefaultCredsNeonApi();

		await pull(baseProps(api, cwd));

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.AWS_ACCESS_KEY_ID).toBe(STORAGE_DEFAULT_TOKEN_ID);
		expect(env.AWS_SECRET_ACCESS_KEY).toBe(
			"s3secret-storagedef01".padEnd(64, "0"),
		);
		expect(api.createCalls).toBe(0);
		expect(api.revealCalls).toBe(1);
		expect(api.credentials.filter((c) => c.revokedAt).length).toBe(0);
	});

	it("reuses a revealed storage default on the next pull", async () => {
		const api = new DefaultCredsNeonApi();

		await pull(baseProps(api, cwd));
		const afterFirst = readFileSync(join(cwd, ".env.local"), "utf8");
		await pull(baseProps(api, cwd));

		expect(api.createCalls).toBe(0);
		expect(readFileSync(join(cwd, ".env.local"), "utf8")).toBe(afterFirst);
	});

	it("keeps the file's working storage key although the branch has a default", async () => {
		const minting = new StorageNeonApi();
		await pull(baseProps(minting, cwd));
		const api = new DefaultCredsNeonApi();
		api.credentials.push(...minting.credentials);

		await pull(baseProps(api, cwd));

		expect(readEnvFile(join(cwd, ".env.local")).AWS_ACCESS_KEY_ID).toBe(
			minting.credentials[0]?.tokenId,
		);
		expect(api.createCalls).toBe(0);
		expect(api.credentials.filter((c) => c.revokedAt)).toEqual([]);
	});

	it.each([
		["has a default key", () => new DefaultCredsNeonApi()],
		["has only the key of an earlier pull", () => new StorageNeonApi()],
	])("repeated pulls and a pull into a second file change no credentials when the branch %s", async (_, createApi) => {
		const api = createApi();
		await pull(baseProps(api, cwd));
		const credentials = structuredClone(api.credentials);
		const created = api.createCalls;

		const logged = await captureLog(async () => {
			await pull(baseProps(api, cwd));
			await pull({ ...baseProps(api, cwd), file: ".env.second" });
			await pull({
				...baseProps(api, cwd),
				file: ".env.third",
				services: ["object-storage"],
			});
		});

		expect(api.credentials).toEqual(credentials);
		expect(api.createCalls).toBe(created);
		expect(logged).not.toContain("*");
		const keyIds = [".env.local", ".env.second", ".env.third"].map(
			(file) => readEnvFile(join(cwd, file)).AWS_ACCESS_KEY_ID,
		);
		expect(new Set(keyIds)).toEqual(new Set([credentials[0]?.tokenId]));
	});

	it("reveals both platform defaults when the AI Gateway is implied", async () => {
		const api = new DefaultCredsNeonApi();

		await pull(baseProps(api, cwd), { implyAiGateway: true });

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.AWS_ACCESS_KEY_ID).toBe(STORAGE_DEFAULT_TOKEN_ID);
		expect(env.NEON_AI_GATEWAY_TOKEN).toBe("nt_live_gatewaydef01_secret");
		expect(api.createCalls).toBe(0);
		expect(api.revealCalls).toBe(2);
	});
});

describe("env pull --service", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-services-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("writes only the selected service's vars, leaving the rest of the file alone", async () => {
		writeFileSync(
			join(cwd, ".env"),
			["APP_NAME=demo", "DATABASE_URL=postgres://mine", ""].join("\n"),
		);

		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			services: ["ai-gateway"],
		});

		const content = readFileSync(join(cwd, ".env"), "utf8");
		expect(content).toMatch(/^NEON_AI_GATEWAY_TOKEN=/m);
		expect(content).toMatch(
			/^NEON_AI_GATEWAY_BASE_URL=https:\/\/br-snowy-frost-12345-api\.ai\.fake\.neon\.tech$/m,
		);
		// A pull scoped to the gateway says nothing about Postgres, so it neither refreshes
		// DATABASE_URL nor prunes it.
		expect(content).toContain("DATABASE_URL=postgres://mine");
		expect(content).toContain("APP_NAME=demo");
	});

	it("overrides a neon.ts rather than intersecting with it", async () => {
		// A policy that enables auth, on a branch that has it — yet `-s postgres` asked for
		// Postgres only, so the auth vars must not be written.
		writeFileSync(join(cwd, "neon.ts"), "export default { auth: {} };\n");
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
		});

		await pull({ ...baseProps(api, cwd), services: ["postgres"] });

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).not.toContain("NEON_AUTH_BASE_URL");
	});

	it("resolves a service the branch has, and nothing else", async () => {
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
		});

		await pull({ ...baseProps(api, cwd), services: ["auth"] });

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(
			/^NEON_AUTH_BASE_URL=https:\/\/auth\.fake\.neon\.tech$/m,
		);
		expect(content).toMatch(/^NEON_AUTH_JWKS_URL=/m);
		expect(content).not.toContain("DATABASE_URL");
	});

	it("pulls the Realtime URL and secret as one service", async () => {
		const api = new FakeNeonApi({
			getProjectBranchRealtime: async () => ({
				enabled: true,
				pending: false,
				invocationUrl: "https://realtime.fake.neon.tech/v1",
			}),
			getProjectBranchRealtimeSecret: async () => ({
				secret: "nrt_live_1_cli-test",
				pending: false,
			}),
		});

		await pull({ ...baseProps(api, cwd), services: ["realtime"] });

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env).toMatchObject({
			NEON_REALTIME_URL: "https://realtime.fake.neon.tech/v1",
			NEON_REALTIME_SECRET: "nrt_live_1_cli-test",
		});
		expect(env).not.toHaveProperty("NEON_REALTIME_DATABASE_NAME");
		expect(env.DATABASE_URL).toBeUndefined();
	});

	it("fails by name when a selected service is not on the branch", async () => {
		await expect(
			pull({ ...baseProps(new FakeNeonApi(), cwd), services: ["auth"] }),
		).rejects.toThrow(/--service auth: branch .* no Neon Auth integration/);
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it("fails by name when object storage is selected but the branch has no buckets", async () => {
		// Without the check this would resolve to nothing at all and report an empty pull,
		// which reads as "your branch has no env" rather than "that service isn't there".
		await expect(
			pull({
				...baseProps(new FakeNeonApi(), cwd),
				services: ["object-storage"],
			}),
		).rejects.toThrow(
			/--service object-storage: branch .* no object-storage buckets/,
		);
	});

	it("says nothing about a previous credential on a first pull, because there isn't one", async () => {
		const logged = await captureLog(async () => {
			await pull({
				...baseProps(new StorageNeonApi(), cwd),
				services: ["object-storage"],
			});
		});

		expect(logged).toContain("* new credential, created by this pull");
		expect(logged).not.toContain("Left the credential it replaced live");
	});

	it("restores a missing storage secret without touching the AI Gateway token that shares the key", async () => {
		const api = new StorageNeonApi();
		await pull(baseProps(api, cwd), { implyAiGateway: true });
		const shared = readEnvFile(join(cwd, ".env.local"));
		dropEnvLine(join(cwd, ".env.local"), "AWS_SECRET_ACCESS_KEY");

		await pull({ ...baseProps(api, cwd), services: ["object-storage"] });

		expect(readEnvFile(join(cwd, ".env.local"))).toEqual(shared);
		expect(api.createCalls).toBe(1);
		expect(api.credentials.filter((c) => c.revokedAt)).toEqual([]);
	});

	it("defers to fetchEnv when the Data API's database cannot be auto-picked", async () => {
		// Data API is per branch *and* database. With several databases and no `neondb`,
		// `fetchEnv` refuses to auto-pick — so claiming "this branch has no Data API" would be
		// a statement this read cannot support. It defers, and fetchEnv names the databases.
		await expect(
			pull({
				...baseProps(new TwoDatabaseNeonApi(), cwd),
				services: ["data-api"],
			}),
		).rejects.toThrow(/cannot auto-pick/);
	});

	it("reports that object storage is unavailable, rather than that the branch has no buckets", async () => {
		// Two different problems with two different fixes. A read that degrades an
		// unavailable feature to an empty list cannot tell them apart, so the selection reads
		// the buckets directly and lets the API's own message through.
		await expect(
			pull({
				...baseProps(new NoStorageFeatureNeonApi(), cwd),
				services: ["object-storage"],
			}),
		).rejects.toThrow(/isn't available for this Neon project/);
	});
});

describe("env pull --env", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-keys-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("writes exactly the selected env variable", async () => {
		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			envKeys: ["DATABASE_URL"],
		});

		expect(readEnvFile(join(cwd, ".env.local"))).toEqual({
			DATABASE_URL: POOLED_DATABASE_URL,
		});
	});

	it("unions exact env variables with complete service bundles", async () => {
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
		});

		await pull({
			...baseProps(api, cwd),
			services: ["auth"],
			envKeys: ["DATABASE_URL"],
		});

		expect(readEnvFile(join(cwd, ".env.local"))).toEqual({
			DATABASE_URL: POOLED_DATABASE_URL,
			NEON_BRANCH: "main",
			NEON_BRANCH_ID: BRANCH_ID,
			NEON_AUTH_BASE_URL: "https://auth.fake.neon.tech",
			NEON_AUTH_JWKS_URL:
				"https://auth.fake.neon.tech/.well-known/jwks.json",
		});
	});

	it("overrides neon.ts instead of intersecting with it", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default { auth: {} };\n");
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
		});

		await pull({
			...baseProps(api, cwd),
			envKeys: ["DATABASE_URL"],
		});

		expect(readEnvFile(join(cwd, ".env.local"))).toEqual({
			DATABASE_URL: POOLED_DATABASE_URL,
		});
	});

	it("leaves every unselected existing variable untouched", async () => {
		writeFileSync(
			join(cwd, ".env"),
			[
				"DATABASE_URL=postgres://stale",
				"DATABASE_URL_UNPOOLED=postgres://mine",
				"NEON_AUTH_BASE_URL=https://mine.example",
				"",
			].join("\n"),
		);

		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			envKeys: ["DATABASE_URL"],
		});

		const env = readEnvFile(join(cwd, ".env"));
		expect(env.DATABASE_URL).toContain("-pooler.fake.neon.tech");
		expect(env.DATABASE_URL_UNPOOLED).toBe("postgres://mine");
		expect(env.NEON_AUTH_BASE_URL).toBe("https://mine.example");
	});

	it("does not mint a credential for the AI Gateway base URL alone", async () => {
		const api = new FakeNeonApi();

		await pull({
			...baseProps(api, cwd),
			envKeys: ["NEON_AI_GATEWAY_BASE_URL"],
		});

		expect(readEnvFile(join(cwd, ".env.local"))).toEqual({
			NEON_AI_GATEWAY_BASE_URL:
				"https://br-snowy-frost-12345-api.ai.fake.neon.tech",
		});
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("rejects the AI Gateway base URL when the gateway is not enabled", async () => {
		await expect(
			pull({
				...baseProps(new UnsupportedCredentialsNeonApi(), cwd),
				envKeys: ["NEON_AI_GATEWAY_BASE_URL"],
			}),
		).rejects.toThrow(
			/--env NEON_AI_GATEWAY_BASE_URL: AI Gateway is not available for this Neon project/,
		);
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it("preserves transient AI Gateway credential-read failures", async () => {
		await expect(
			pull({
				...baseProps(new NoCredentialsNeonApi(), cwd),
				envKeys: ["NEON_AI_GATEWAY_BASE_URL"],
			}),
		).rejects.toThrow(/HTTP 503 Service Unavailable/);
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it("names --env when the selected variable is unavailable", async () => {
		await expect(
			pull({
				...baseProps(new FakeNeonApi(), cwd),
				envKeys: ["NEON_AUTH_BASE_URL"],
			}),
		).rejects.toThrow(
			/--env NEON_AUTH_BASE_URL: branch .* no Neon Auth integration/,
		);
	});
});

describe("env pull function host suffix", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-fn-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	const suffix = ".compute.fake.neon.tech";
	const helloUrl = `https://${BRANCH_ID}-hello${suffix}`;
	const pulled = () => readEnvFile(join(cwd, ".env.local"));

	it("writes the branch id and suffix that functionBaseUrl reads, with no neon.ts", async () => {
		await pull(baseProps(new FakeNeonApi(), cwd));

		const env = pulled();
		expect(env.NEON_BRANCH_ID).toBe(BRANCH_ID);
		expect(env.NEON_FUNCTION_HOST_SUFFIX).toBe(suffix);
		expect(functionBaseUrl("hello", env)).toBe(helloUrl);
		expect(env.DATABASE_URL).toBeDefined();
	});

	it("writes the suffix when the implied AI Gateway mints a credential", async () => {
		await pull(baseProps(new FakeNeonApi(), cwd), { implyAiGateway: true });

		const env = pulled();
		expect(env.NEON_FUNCTION_HOST_SUFFIX).toBe(suffix);
		expect(env.NEON_AI_GATEWAY_TOKEN).toBeDefined();
	});

	it("writes the suffix for a neon.ts that declares no functions", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");

		await pull(baseProps(new FakeNeonApi(), cwd));

		expect(pulled().NEON_FUNCTION_HOST_SUFFIX).toBe(suffix);
	});

	it("writes the suffix when neon.ts function env vars are unset", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_PULL_TEST";
		delete process.env[key];
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { functions: { hello: " +
				`{ name: 'Hello', source: './hello.ts', env: { SECRET: process.env.${key} } } } } };\n`,
		);

		try {
			await pull(baseProps(new FakeNeonApi(), cwd));
			const env = pulled();
			expect(functionBaseUrl("hello", env)).toBe(helloUrl);
			expect(env.SECRET).toBeUndefined();
			expect(process.env[key]).toBeUndefined();
		} finally {
			delete process.env[key];
		}
	});

	it("prunes the per-function URLs earlier releases wrote", async () => {
		writeFileSync(
			join(cwd, ".env.local"),
			"NEON_FUNCTION_HELLO_BASE_URL=https://stale.example/\nKEEP=1\n",
		);

		await pull(baseProps(new FakeNeonApi(), cwd));

		const env = pulled();
		expect(env.NEON_FUNCTION_HELLO_BASE_URL).toBeUndefined();
		expect(env.KEEP).toBe("1");
		expect(env.NEON_FUNCTION_HOST_SUFFIX).toBe(suffix);
	});

	it("leaves function vars alone on a postgres-scoped pull", async () => {
		writeFileSync(
			join(cwd, ".env.local"),
			`NEON_FUNCTION_HELLO_BASE_URL=${helloUrl}\nNEON_FUNCTION_HOST_SUFFIX=${suffix}\n`,
		);

		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			services: ["postgres"],
		});

		const env = pulled();
		expect(env.NEON_FUNCTION_HELLO_BASE_URL).toBe(helloUrl);
		expect(env.NEON_FUNCTION_HOST_SUFFIX).toBe(suffix);
		expect(env.NEON_BRANCH_ID).toBe(BRANCH_ID);
	});

	it("--service functions writes the branch identity and suffix without a database read", async () => {
		writeFileSync(
			join(cwd, ".env.local"),
			"NEON_FUNCTION_HELLO_BASE_URL=https://stale.example/\n",
		);
		// Routing is derived from the branch's compute endpoint: no function listing, no role.
		const api = new FakeNeonApi({
			listBranchFunctions: async () => {
				throw new Error("env pull must not list functions");
			},
			getConnectionUri: async () => {
				throw new Error(
					"--service functions must not read a connection string",
				);
			},
		});

		await pull({ ...baseProps(api, cwd), services: ["functions"] });

		expect(pulled()).toEqual({
			NEON_BRANCH: BRANCH_NAME,
			NEON_BRANCH_ID: BRANCH_ID,
			NEON_FUNCTION_HOST_SUFFIX: suffix,
		});
	});

	it("--env NEON_FUNCTION_HOST_SUFFIX writes only that variable", async () => {
		await pull({
			...baseProps(new FakeNeonApi(), cwd),
			envKeys: ["NEON_FUNCTION_HOST_SUFFIX"],
		});

		expect(pulled()).toEqual({ NEON_FUNCTION_HOST_SUFFIX: suffix });
	});
});

/** Remove one assignment from a dotenv file, leaving everything else in place. */
const dropEnvLine = (path: string, key: string): void => {
	writeFileSync(
		path,
		readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => !line.startsWith(`${key}=`))
			.join("\n"),
	);
};

/** A branch with two databases and no `neondb`, which `fetchEnv` refuses to auto-pick from. */
class TwoDatabaseNeonApi extends FakeNeonApi {
	override async listBranchDatabases(
		projectId: string,
		branchId: string,
	): Promise<NeonDatabaseSnapshot[]> {
		void projectId;
		return [
			{ name: "orders", branchId, ownerName: "neondb_owner" },
			{ name: "analytics", branchId, ownerName: "neondb_owner" },
		];
	}
}

/** A project in a region where object storage isn't deployed. */
class NoStorageFeatureNeonApi extends FakeNeonApi {
	override async listBranchBuckets(): Promise<NeonBucketSnapshot[]> {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"Object storage (buckets) isn't available for this Neon project (HTTP 404 Not Found).",
		);
	}
}

/** A project where the branch-credentials endpoint answers "unavailable" for either call. */
class NoCredentialsNeonApi extends FakeNeonApi {
	private readonly unavailable = (): never => {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"Branch credentials isn't available for this Neon project (HTTP 503 Service Unavailable).",
			{ details: { status: 503 } },
		);
	};
	override async createCredential(): Promise<NeonCredentialSecret> {
		return this.unavailable();
	}
	override async listCredentials(): Promise<NeonCredentialMeta[]> {
		return this.unavailable();
	}
	override async revealCredential(): Promise<NeonCredentialReveal> {
		return this.unavailable();
	}
}

/** A project whose region does not expose the branch-credentials endpoint. */
class UnsupportedCredentialsNeonApi extends FakeNeonApi {
	override async listCredentials(): Promise<NeonCredentialMeta[]> {
		throw new PlatformError(
			ErrorCode.FeatureUnavailable,
			"Branch credentials isn't available for this Neon project (HTTP 404 Not Found).",
			{ details: { status: 404 } },
		);
	}
}

describe("env pull with the AI Gateway implied (no neon.ts)", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-gateway-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("pulls the gateway vars, which the branch read-back cannot report on its own", async () => {
		const result = await pull(baseProps(new FakeNeonApi(), cwd), {
			implyAiGateway: true,
		});

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).toMatch(/^NEON_AI_GATEWAY_TOKEN=/m);
		expect(content).toMatch(/^NEON_AI_GATEWAY_BASE_URL=/m);
		expect(result.status).toBe("written");
		if (result.status === "written") expect(result.skipped).toBeUndefined();
	});

	it("leaves the policy in charge when a neon.ts exists", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");

		await pull(baseProps(new FakeNeonApi(), cwd), {
			implyAiGateway: true,
		});

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).not.toContain("NEON_AI_GATEWAY");
	});

	it("drops the gateway and says so when the project cannot mint a credential", async () => {
		// The gateway is implied, never named by the user, so a project that doesn't have it
		// must still get the rest of its env — but the result has to report the gap rather
		// than pass for a complete pull.
		let result: PullOutcome | undefined;
		const logged = await captureLog(async () => {
			result = await pull(baseProps(new NoCredentialsNeonApi(), cwd), {
				implyAiGateway: true,
			});
		});

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).not.toContain("NEON_AI_GATEWAY");
		expect(logged).toContain(
			"Could not reach the AI Gateway's credentials",
		);
		// The warning names the vars that were not written, and does not assert a cause the
		// error code cannot distinguish (unavailable project vs transient failure).
		expect(logged).toContain("NEON_AI_GATEWAY_TOKEN");
		expect(logged).toContain("or the call failed");
		expect(result?.status).toBe("written");
		if (result?.status === "written") {
			expect(result.skipped).toEqual(["ai-gateway"]);
		}
	});

	it("keeps an existing gateway token when the gateway could not be reached", async () => {
		// `PLATFORM_FEATURE_UNAVAILABLE` covers a transient incident as well as a project that
		// genuinely lacks the feature, and a pull that could not reach the gateway is not
		// evidence that the branch no longer has one. Pruning here would delete a working
		// token whose secret exists nowhere else, and strand the credential behind it.
		writeFileSync(
			join(cwd, ".env"),
			[
				"NEON_AI_GATEWAY_TOKEN=nt_live_credfake0001_secret",
				"NEON_AI_GATEWAY_BASE_URL=https://br-snowy-frost-12345-api.ai.fake.neon.tech",
				"",
			].join("\n"),
		);

		await captureLog(async () => {
			await pull(baseProps(new NoCredentialsNeonApi(), cwd), {
				implyAiGateway: true,
			});
		});

		const content = readFileSync(join(cwd, ".env"), "utf8");
		expect(content).toContain(
			"NEON_AI_GATEWAY_TOKEN=nt_live_credfake0001_secret",
		);
		expect(content).toMatch(/^DATABASE_URL=/m);
	});

	it("prunes gateway vars left over from a different branch, even when the gateway is unreachable", async () => {
		// The other half of the rule above. Not pruning is only defensible for *this* branch's
		// values; a token carried over from another branch is stale by definition, and keeping
		// it would leave the app sending AI traffic to the wrong branch's gateway — a silent
		// failure, and a worse one than losing a token.
		writeFileSync(
			join(cwd, ".env"),
			[
				"NEON_AI_GATEWAY_TOKEN=nt_live_someothercred_secret",
				"NEON_AI_GATEWAY_BASE_URL=https://br-somewhere-else-99999-api.ai.fake.neon.tech",
				"",
			].join("\n"),
		);

		await captureLog(async () => {
			await pull(baseProps(new NoCredentialsNeonApi(), cwd), {
				implyAiGateway: true,
			});
		});

		const content = readFileSync(join(cwd, ".env"), "utf8");
		expect(content).not.toContain("NEON_AI_GATEWAY");
		expect(content).toMatch(/^DATABASE_URL=/m);
	});

	it.each([
		[
			"mentions the branch id elsewhere",
			`https://br-old-00000-api.ai.fake.neon.tech/?from=${BRANCH_ID}`,
		],
		[
			"carries the branch id as userinfo",
			`https://${BRANCH_ID}-api.ai.@br-old-00000-api.ai.fake.neon.tech`,
		],
		["is not a URL at all", `not-a-url-${BRANCH_ID}-api.ai.`],
	])("prunes a gateway URL that %s", async (_case, baseUrl) => {
		// Ownership is the parsed hostname, not a prefix of the raw string. A value that only
		// looks like this branch's gateway is not this branch's gateway, and keeping it would
		// misroute traffic silently.
		writeFileSync(
			join(cwd, ".env"),
			[
				"NEON_AI_GATEWAY_TOKEN=nt_live_someothercred_secret",
				`NEON_AI_GATEWAY_BASE_URL=${baseUrl}`,
				"",
			].join("\n"),
		);

		await captureLog(async () => {
			await pull(baseProps(new NoCredentialsNeonApi(), cwd), {
				implyAiGateway: true,
			});
		});

		const content = readFileSync(join(cwd, ".env"), "utf8");
		expect(content).not.toContain("NEON_AI_GATEWAY");
		expect(content).toMatch(/^DATABASE_URL=/m);
	});

	it("stays off for the pull bundled into link / checkout / apply", async () => {
		// An auto-pull is a side effect of another command; minting a credential for a
		// service the user never named is not something a side effect should do.
		await autoPullEnvAfterPin({
			...baseProps(new FakeNeonApi(), cwd),
			envPull: true,
		});

		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
		expect(content).not.toContain("NEON_AI_GATEWAY");
	});
});

const CLAIMABLE_ORIGIN = "https://claimable.neon.tech";
const CLAIMABLE_API_HOST = `${CLAIMABLE_ORIGIN}/v1`;

const writeClaimableLink = (
	cwd: string,
): { contextFile: string; configDir: string } => {
	const contextFile = join(cwd, ".neon");
	const configDir = join(cwd, "config");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		contextFile,
		JSON.stringify({
			projectId: PROJECT_ID,
			branch: BRANCH_NAME,
		}),
	);
	writeClaimableCredentials(configDir, {
		version: 1,
		origin: CLAIMABLE_ORIGIN,
		registrationId: "reg_test",
		projectId: PROJECT_ID,
		branchId: BRANCH_ID,
		identityAssertion: "signed-identity-assertion",
		expiresAt: "2027-01-01T00:00:00.000Z",
	});
	return { contextFile, configDir };
};

const claimableProps = (api: FakeNeonApi, cwd: string): EnvPullProps => {
	const { contextFile, configDir } = writeClaimableLink(cwd);
	return {
		...baseProps(api, cwd),
		contextFile,
		configDir,
		apiHost: CLAIMABLE_API_HOST,
	};
};

describe("env pull on a claimable project", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-claimable-"));
	});
	afterEach(() => {
		clearAuthContext();
		rmSync(cwd, { recursive: true, force: true });
	});

	it("writes the postgres bundle and does not mint a credential", async () => {
		const api = new FakeNeonApi();
		await pull(claimableProps(api, cwd), { implyAiGateway: true });

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toContain("-pooler.fake.neon.tech");
		expect(env.DATABASE_URL_UNPOOLED).toContain(
			`${BRANCH_ID}.fake.neon.tech`,
		);
		expect(env.NEON_BRANCH).toBe(BRANCH_NAME);
		expect(env.NEON_AI_GATEWAY_TOKEN).toBeUndefined();
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("includes Auth and Data API when those GETs show them enabled", async () => {
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
			getNeonDataApi: async () => ({
				url: "https://data.fake.neon.tech/rest/v1",
			}),
		});

		await pull(claimableProps(api, cwd), { implyAiGateway: true });

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.NEON_AUTH_BASE_URL).toBe("https://auth.fake.neon.tech");
		expect(env.NEON_AUTH_JWKS_URL).toBe(
			"https://auth.fake.neon.tech/.well-known/jwks.json",
		);
		expect(env.NEON_DATA_API_URL).toBe(
			"https://data.fake.neon.tech/rest/v1",
		);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("still implies the AI Gateway when a credential file is overridden by the Neon API host", async () => {
		const api = new FakeNeonApi();
		const { contextFile, configDir } = writeClaimableLink(cwd);
		await pull(
			{
				...baseProps(api, cwd),
				contextFile,
				configDir,
			},
			{ implyAiGateway: true },
		);

		expect(api.credentialCreateCalls).toBe(1);
		expect(readFileSync(join(cwd, ".env.local"), "utf8")).toMatch(
			/^NEON_AI_GATEWAY_TOKEN=/m,
		);
	});

	it("still skips minting after checkout rewrote .neon without a claimable field", async () => {
		const api = new FakeNeonApi();
		const { contextFile, configDir } = writeClaimableLink(cwd);
		writeFileSync(
			contextFile,
			JSON.stringify({ projectId: PROJECT_ID, branch: BRANCH_NAME }),
		);
		await pull(
			{
				...baseProps(api, cwd),
				contextFile,
				configDir,
				apiHost: CLAIMABLE_API_HOST,
			},
			{ implyAiGateway: true },
		);

		expect(api.credentialCreateCalls).toBe(0);
		expect(readFileSync(join(cwd, ".env.local"), "utf8")).not.toContain(
			"NEON_AI_GATEWAY",
		);
	});

	it("still skips minting when auth is claimable even without a credential file", async () => {
		const api = new FakeNeonApi();
		setAuthContext({ source: "claimable", configDir: cwd });
		await pull(baseProps(api, cwd), { implyAiGateway: true });

		expect(api.credentialCreateCalls).toBe(0);
		expect(readFileSync(join(cwd, ".env.local"), "utf8")).not.toContain(
			"NEON_AI_GATEWAY",
		);
	});

	it("fails when neon.ts declares the AI Gateway", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { aiGateway: true } };\n",
		);
		const api = new FakeNeonApi();
		await expect(
			pull(claimableProps(api, cwd), { implyAiGateway: true }),
		).rejects.toThrow(
			/ai-gateway.*cannot be used on an unclaimed Claimable Neon project/s,
		);
		expect(api.credentialCreateCalls).toBe(0);
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it("uses --config even when cwd neon.ts names an unsupported service", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { aiGateway: true } };\n",
		);
		const selected = join(cwd, "claimable.ts");
		writeFileSync(selected, "export default {};\n");
		const api = new FakeNeonApi();
		await pull({ ...claimableProps(api, cwd), config: selected });

		expect(readEnvFile(join(cwd, ".env.local")).DATABASE_URL).toBeDefined();
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("fails when neon.ts declares Auth that is not on the branch", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default { auth: {} };\n");
		const api = new FakeNeonApi();
		await expect(pull(claimableProps(api, cwd))).rejects.toThrow(
			/auth.*neon deploy/s,
		);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("pulls Auth and Data API from neon.ts when those GETs show them enabled", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { auth: {}, dataApi: true };\n",
		);
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
			getNeonDataApi: async () => ({
				url: "https://data.fake.neon.tech/rest/v1",
			}),
		});

		await pull(claimableProps(api, cwd));

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_AUTH_BASE_URL).toBe("https://auth.fake.neon.tech");
		expect(env.NEON_DATA_API_URL).toBe(
			"https://data.fake.neon.tech/rest/v1",
		);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("does not pull live Auth when neon.ts does not declare it", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
		const api = new FakeNeonApi({
			getNeonAuth: async () => ({
				projectId: "auth-project",
				jwksUrl: "https://auth.fake.neon.tech/.well-known/jwks.json",
				baseUrl: "https://auth.fake.neon.tech",
			}),
		});

		await pull(claimableProps(api, cwd));

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_AUTH_BASE_URL).toBeUndefined();
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("keeps the Auth variables the file has while Auth is enabled", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
		writeFileSync(
			join(cwd, ".env.local"),
			"NEON_AUTH_BASE_URL=https://auth-previous.fake.neon.tech\n" +
				"NEON_REALTIME_URL=wss://realtime-previous.fake.neon.tech/v1\n",
		);
		const api = new FakeNeonApi({ getNeonAuth: async () => LIVE_AUTH });

		await pull(claimableProps(api, cwd));

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.NEON_AUTH_BASE_URL).toBe(LIVE_AUTH.baseUrl);
		expect(env).not.toHaveProperty("NEON_REALTIME_URL");
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("removes the variables of Realtime that is being turned off", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
		const file = join(cwd, ".env.local");
		writeFileSync(file, "NEON_REALTIME_URL=old\n");
		let reads = 0;
		const api = new FakeNeonApi({
			getProjectBranchRealtime: async () => {
				reads += 1;
				return { enabled: reads === 1, pending: reads === 1 };
			},
		});

		await pull(claimableProps(api, cwd));

		expect(readEnvFile(file)).not.toHaveProperty("NEON_REALTIME_URL");
		expect(readEnvFile(file).DATABASE_URL).toBeDefined();
	});

	it("fails when neon.ts declares functions", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { functions: { hello: " +
				"{ name: 'Hello', source: './hello.ts' } } } };\n",
		);
		const api = new FakeNeonApi();
		await expect(pull(claimableProps(api, cwd))).rejects.toThrow(
			/functions.*cannot be used on an unclaimed Claimable Neon project/s,
		);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("warns and writes nothing when only unsupported services were selected", async () => {
		writeFileSync(
			join(cwd, ".env.local"),
			"DATABASE_URL=postgres://keep\n",
		);
		const api = new FakeNeonApi();
		let result: PullOutcome | undefined;
		const logged = await captureLog(async () => {
			result = await pull({
				...claimableProps(api, cwd),
				services: ["ai-gateway"],
			});
		});

		expect(result?.status).toBe("empty");
		expect(logged).toMatch(/Skipped ai-gateway/);
		expect(logged).not.toMatch(/no DATABASE_URL or enabled Auth/);
		expect(readFileSync(join(cwd, ".env.local"), "utf8")).toBe(
			"DATABASE_URL=postgres://keep\n",
		);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("writes postgres when mixed with an unsupported service", async () => {
		const api = new FakeNeonApi();
		const logged = await captureLog(async () => {
			await pull({
				...claimableProps(api, cwd),
				services: ["postgres", "ai-gateway"],
			});
		});

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_AI_GATEWAY_TOKEN).toBeUndefined();
		expect(logged).toMatch(/Skipped ai-gateway/);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("refreshes NEON_BRANCH when it is selected with a Postgres key", async () => {
		writeFileSync(join(cwd, ".env.local"), "NEON_BRANCH=stale\n");
		const api = new FakeNeonApi();
		await pull({
			...claimableProps(api, cwd),
			envKeys: ["DATABASE_URL", "NEON_BRANCH"],
		});

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_BRANCH).toBe(BRANCH_NAME);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("does not prune persisted function URLs when functions is skipped", async () => {
		writeFileSync(
			join(cwd, ".env.local"),
			"NEON_FUNCTION_HELLO_BASE_URL=https://keep.example\n",
		);
		const api = new FakeNeonApi();
		const logged = await captureLog(async () => {
			await pull({
				...claimableProps(api, cwd),
				services: ["postgres", "functions"],
			});
		});

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_FUNCTION_HELLO_BASE_URL).toBe("https://keep.example");
		expect(logged).toMatch(/Skipped functions/);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("warns and skips an unpaired storage key instead of throwing", async () => {
		const api = new FakeNeonApi();
		let result: PullOutcome | undefined;
		const logged = await captureLog(async () => {
			result = await pull({
				...claimableProps(api, cwd),
				envKeys: ["AWS_ACCESS_KEY_ID"],
			});
		});

		expect(result?.status).toBe("empty");
		expect(logged).toMatch(/Skipped object-storage/);
		expect(logged).not.toMatch(/no DATABASE_URL or enabled Auth/);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("still fails by name when Auth is selected but not enabled", async () => {
		await expect(
			pull({
				...claimableProps(new FakeNeonApi(), cwd),
				services: ["auth"],
			}),
		).rejects.toThrow(/--service auth: branch .* no Neon Auth integration/);
	});

	const enabledRealtime = () => ({
		getProjectBranchRealtime: async () => ({
			enabled: true,
			pending: false,
			invocationUrl: "https://realtime.fake.neon.tech/v1",
		}),
	});

	it("includes Realtime when the live GET shows it enabled", async () => {
		const api = new FakeNeonApi(enabledRealtime());

		await pull(claimableProps(api, cwd), { implyAiGateway: true });

		const env = readEnvFile(join(cwd, ".env.local"));
		const { secret } = await api.getProjectBranchRealtimeSecret(
			PROJECT_ID,
			BRANCH_ID,
		);
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_REALTIME_URL).toBe(
			"https://realtime.fake.neon.tech/v1",
		);
		expect(env.NEON_REALTIME_SECRET).toBe(secret);
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("writes Postgres when the project's region has no Realtime", async () => {
		const api = new FakeNeonApi({
			getProjectBranchRealtime: async () => {
				throw new PlatformError(
					ErrorCode.NotFound,
					"Realtime is not available for this project",
					{ details: { status: 404 } },
				);
			},
		});

		await pull(claimableProps(api, cwd), { implyAiGateway: true });

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_REALTIME_URL).toBeUndefined();
	});

	it("pulls Realtime from neon.ts when the GET shows it enabled", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { realtime: { allowedOrigins: ['http://localhost:3000'] } } };\n",
		);
		const api = new FakeNeonApi(enabledRealtime());

		await pull(claimableProps(api, cwd));

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env.NEON_REALTIME_URL).toBe(
			"https://realtime.fake.neon.tech/v1",
		);
		expect(env.NEON_REALTIME_SECRET).toBeDefined();
	});

	it("fails when neon.ts declares Realtime that is not on the branch", async () => {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { realtime: true } };\n",
		);
		const api = new FakeNeonApi();

		await expect(pull(claimableProps(api, cwd))).rejects.toThrow(
			/realtime.*neon deploy/s,
		);
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it("pulls --service realtime instead of skipping it", async () => {
		const api = new FakeNeonApi(enabledRealtime());
		const logged = await captureLog(async () => {
			await pull({ ...claimableProps(api, cwd), services: ["realtime"] });
		});

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.NEON_REALTIME_URL).toBe(
			"https://realtime.fake.neon.tech/v1",
		);
		expect(env.DATABASE_URL).toBeUndefined();
		expect(logged).not.toMatch(/Skipped realtime/);
	});
});

/**
 * Branch-level `getConnectionUri` failure, to exercise the auto-pull failure path. The pin
 * (`link` / `checkout`) has already happened by the time auto-pull runs, so a pull failure
 * must degrade to a non-throwing `failed` result rather than tearing down the command.
 */
class UnreachableNeonApi extends FakeNeonApi {
	override async getConnectionUri(): Promise<{ uri: string }> {
		throw new Error("boom: Neon API unreachable");
	}
}

describe("env pull with optional services (init after a new neon.ts)", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-optional-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("skips a declared service the branch does not have yet", async () => {
		let result: PullOutcome | undefined;
		await captureLog(async () => {
			result = await pull({
				...baseProps(new FakeNeonApi(), cwd),
				services: ["postgres", "auth"],
				optionalServices: ["auth"],
			});
		});

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(env.DATABASE_URL).toBeDefined();
		expect(env).not.toHaveProperty("NEON_AUTH_BASE_URL");
		expect(result).toMatchObject({ status: "written", skipped: ["auth"] });
	});

	it("skips a declared service the project's region does not offer", async () => {
		const api = new FakeNeonApi({
			getProjectBranchRealtime: async () => {
				throw new PlatformError(
					ErrorCode.NotFound,
					"Realtime is not available for this project",
					{ details: { status: 404 } },
				);
			},
		});

		let result: PullOutcome | undefined;
		await captureLog(async () => {
			result = await pull({
				...baseProps(api, cwd),
				services: ["postgres", "realtime"],
				optionalServices: ["realtime"],
			});
		});

		expect(readEnvFile(join(cwd, ".env.local")).DATABASE_URL).toBeDefined();
		expect(result).toMatchObject({
			status: "written",
			skipped: ["realtime"],
		});
	});
});

const FUNCTIONS_ONLY_POLICY =
	"export default { functions: { hello: { name: 'Hello', source: './hello.ts' } } };\n";

describe("env pull with a neon.ts that omits a service the file has", () => {
	const enabled: FakeOverrides = {
		getNeonAuth: async () => LIVE_AUTH,
		getNeonDataApi: async () => ({
			url: "https://data.fake.neon.tech/neondb/rest/v1",
		}),
		getProjectBranchRealtime: async () => ({
			enabled: true,
			pending: false,
			invocationUrl: "https://realtime.fake.neon.tech/v1",
		}),
	};
	const SERVICE_KEYS = [
		"NEON_AUTH_BASE_URL",
		"NEON_AUTH_JWKS_URL",
		"NEON_DATA_API_URL",
		"NEON_REALTIME_URL",
		"NEON_REALTIME_SECRET",
	];
	let cwd: string;
	let file: string;
	const writePolicy = (policy: string): void => {
		writeFileSync(join(cwd, "neon.ts"), policy);
	};
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-omitted-"));
		file = join(cwd, ".env.local");
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it.each([
		["the pull in deploy, link, and checkout", { bundled: true }],
		["a plain pull", { implyAiGateway: true }],
	])("keeps the variables of enabled services in %s", async (_, opts) => {
		const api = new FakeNeonApi(enabled);
		await pull(baseProps(api, cwd));
		const before = readFileSync(file, "utf8");
		expect(Object.keys(readEnvFile(file))).toEqual(
			expect.arrayContaining(SERVICE_KEYS),
		);
		writePolicy(FUNCTIONS_ONLY_POLICY);

		const result = await pull(baseProps(api, cwd), opts);

		expect(readFileSync(file, "utf8")).toBe(before);
		expect(result).toMatchObject({ files: [{ removed: [] }] });
		expect(api.credentialCreateCalls).toBe(0);
	});

	it("keeps them while a bucket neon.ts declares is not deployed yet", async () => {
		const api = new FakeNeonApi(enabled);
		await pull(baseProps(api, cwd));
		writePolicy("export default { buckets: { assets: {} } };\n");

		const result = await pull(baseProps(api, cwd), { bundled: true });

		expect(result).toMatchObject({
			files: [{ removed: [] }],
			undeployed: ["bucket:assets"],
		});
		expect(Object.keys(readEnvFile(file))).toEqual(
			expect.arrayContaining(SERVICE_KEYS),
		);
	});

	it("replaces another branch's values with this branch's", async () => {
		writePolicy(FUNCTIONS_ONLY_POLICY);
		writeFileSync(
			file,
			"NEON_BRANCH_ID=br-previous\nNEON_AUTH_BASE_URL=https://auth-previous.fake.neon.tech\n",
		);

		await pull(baseProps(new FakeNeonApi(enabled), cwd), { bundled: true });

		expect(readEnvFile(file)).toMatchObject({
			NEON_BRANCH_ID: BRANCH_ID,
			NEON_AUTH_BASE_URL: LIVE_AUTH.baseUrl,
		});
	});

	describe("with several databases", () => {
		const urlOf = (name: string, host = "ep-current"): string =>
			`https://${host}.apirest.fake.neon.tech/${name}/rest/v1`;
		const line = (url: string): string => `NEON_DATA_API_URL=${url}\n`;
		const urlsAfterPull = async (
			databases: readonly string[],
			withDataApi: readonly string[],
			saved: readonly string[],
			onRead: (database: string) => void = () => {},
		): Promise<(string | undefined)[]> => {
			const names = saved.map((_, index) => `.env.${index}`);
			writePolicy(
				`export default { envFiles: ${JSON.stringify(names)} };\n`,
			);
			names.forEach((name, index) => {
				writeFileSync(join(cwd, name), saved[index] ?? "");
			});
			const api = new FakeNeonApi({
				getNeonDataApi: async (_project, _branch, database) => {
					onRead(database);
					return withDataApi.includes(database)
						? { url: urlOf(database) }
						: null;
				},
			});
			api.listBranchDatabases = async (_project, branchId) =>
				databases.map((name) => ({
					name,
					branchId,
					ownerName: "neondb_owner",
				}));
			await pull(
				{ ...baseProps(api, cwd), roleName: "neondb_owner" },
				{ bundled: true },
			);
			return names.map(
				(name) => readEnvFile(join(cwd, name)).NEON_DATA_API_URL,
			);
		};

		it("follows the Data API of each file's own database to another branch", async () => {
			const app = line(urlOf("app", "ep-previous"));
			const neondb = line(urlOf("neondb", "ep-previous"));
			const both = ["app", "neondb"];
			expect(await urlsAfterPull(both, both, [app, neondb])).toEqual([
				urlOf("app"),
				urlOf("neondb"),
			]);
			expect(await urlsAfterPull(both, both, [neondb, app])).toEqual([
				urlOf("neondb"),
				urlOf("app"),
			]);
		});

		it("removes it when that database has no Data API on the branch, and does not add another's later", async () => {
			const pullTwice = async (saved: readonly string[]) => {
				const urls = await urlsAfterPull(
					["app", "neondb"],
					["neondb"],
					saved,
				);
				return urls.map((url) => (url ? line(url) : ""));
			};
			const first = await pullTwice([
				line(urlOf("app")),
				line(urlOf("neondb")),
			]);
			expect(first).toEqual(["", line(urlOf("neondb"))]);
			expect(await pullTwice(first)).toEqual(first);
		});

		it.each([
			[
				"a trailing slash",
				`${urlOf("app", "ep-previous")}/`,
				urlOf("app"),
			],
			["a reference", "$APP_DATA_API_URL", "$APP_DATA_API_URL"],
			["a malformed database name", urlOf("app%"), urlOf("app%")],
			["an encoded name", urlOf("%61pp", "ep-previous"), urlOf("app")],
			[
				"a path before the database",
				"https://ep-previous.fake.neon.tech/proj/app/rest/v1",
				urlOf("app"),
			],
		])("does not move a value with %s to another database", async (_, saved, expected) => {
			const both = ["app", "neondb"];
			expect(await urlsAfterPull(both, both, [line(saved)])).toEqual([
				expected,
			]);
		});

		it("reads only the databases that the files use", async () => {
			const both = ["app", "neondb"];
			const reads: string[] = [];
			await urlsAfterPull(both, both, [line(urlOf("app"))], (database) =>
				reads.push(database),
			);
			expect(reads).toEqual(["app"]);
		});

		it("fills an empty value for neondb or the only database", async () => {
			expect(
				await urlsAfterPull(
					["app", "neondb"],
					["app", "neondb"],
					[line("")],
				),
			).toEqual([urlOf("neondb")]);
			expect(await urlsAfterPull(["app"], ["app"], [line("")])).toEqual([
				urlOf("app"),
			]);
		});
	});

	it("removes them once the service is disabled on the branch", async () => {
		await pull(baseProps(new FakeNeonApi(enabled), cwd));
		writePolicy(FUNCTIONS_ONLY_POLICY);
		const api = new FakeNeonApi({
			...enabled,
			getProjectBranchRealtime: async () => ({
				enabled: false,
				pending: false,
			}),
		});

		const result = await pull(baseProps(api, cwd), { bundled: true });

		expect(result).toMatchObject({
			files: [{ removed: ["NEON_REALTIME_URL", "NEON_REALTIME_SECRET"] }],
		});
		expect(readEnvFile(file).NEON_AUTH_BASE_URL).toBe(LIVE_AUTH.baseUrl);
	});

	it.each([
		["neon.ts is deployed", FUNCTIONS_ONLY_POLICY],
		[
			"neon.ts has a missing bucket",
			"export default { buckets: { missing: {} } };\n",
		],
	])("removes the variables of Realtime that is being turned off when %s", async (_, policy) => {
		await pull(baseProps(new FakeNeonApi(enabled), cwd));
		writePolicy(policy);
		let reads = 0;
		const api = new FakeNeonApi({
			...enabled,
			getProjectBranchRealtime: async () => {
				reads += 1;
				return { enabled: reads === 1, pending: reads === 1 };
			},
		});

		const result = await pull(baseProps(api, cwd), { bundled: true });

		expect(result).toMatchObject({
			files: [{ removed: ["NEON_REALTIME_URL", "NEON_REALTIME_SECRET"] }],
		});
	});

	it("fails and leaves the file as it is when the Realtime change does not finish", async () => {
		await pull(baseProps(new FakeNeonApi(enabled), cwd));
		const before = readFileSync(file, "utf8");
		writePolicy(FUNCTIONS_ONLY_POLICY);
		const api = new FakeNeonApi({
			...enabled,
			getProjectBranchRealtime: async () => ({
				enabled: true,
				pending: true,
			}),
		});
		vi.stubEnv("NEON_REALTIME_POLL_INTERVAL_MS", "1");
		vi.stubEnv("NEON_REALTIME_POLL_TIMEOUT_MS", "10");
		try {
			await expect(
				pull(baseProps(api, cwd), { bundled: true }),
			).rejects.toThrow("Timed out waiting for a Realtime change");
		} finally {
			vi.unstubAllEnvs();
		}

		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("fails when the Realtime secret stays pending", async () => {
		await pull(baseProps(new FakeNeonApi(enabled), cwd));
		writePolicy(FUNCTIONS_ONLY_POLICY);
		const api = new FakeNeonApi({
			...enabled,
			getProjectBranchRealtimeSecret: async () => ({
				secret: "previous",
				pending: true,
			}),
		});
		vi.stubEnv("NEON_REALTIME_POLL_TIMEOUT_MS", "10");
		try {
			await expect(
				pull(baseProps(api, cwd), { bundled: true }),
			).rejects.toThrow("Timed out waiting for a Realtime change");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("fills a variable that a pull of another branch left empty", async () => {
		writePolicy(FUNCTIONS_ONLY_POLICY);
		writeFileSync(file, "NEON_AUTH_BASE_URL=\nNEON_DATA_API_URL=\n");

		await pull(baseProps(new FakeNeonApi(enabled), cwd), { bundled: true });

		expect(readEnvFile(file)).toMatchObject({
			NEON_AUTH_BASE_URL: LIVE_AUTH.baseUrl,
			NEON_DATA_API_URL: "https://data.fake.neon.tech/neondb/rest/v1",
		});
	});

	it("removes them when neon.ts sets the service to false", async () => {
		const api = new FakeNeonApi(enabled);
		await pull(baseProps(api, cwd));
		writePolicy("export default { dataApi: false };\n");

		await pull(baseProps(api, cwd), { bundled: true });

		const pulled = readEnvFile(file);
		expect(pulled).not.toHaveProperty("NEON_DATA_API_URL");
		expect(pulled.NEON_AUTH_BASE_URL).toBe(LIVE_AUTH.baseUrl);
	});

	it.each([
		["is deployed", FUNCTIONS_ONLY_POLICY],
		["lacks a bucket", "export default { buckets: { missing: {} } };\n"],
	])("adds no other variable of a service the file has one of when neon.ts %s", async (_, policy) => {
		writePolicy(policy);
		const names = ["NEON_REALTIME_URL", "NEON_AI_GATEWAY_BASE_URL"];
		writeFileSync(file, names.map((name) => `${name}=old\n`).join(""));
		const api = new FakeNeonApi(enabled);

		await pull(baseProps(api, cwd), { bundled: true });

		const pulled = readEnvFile(file);
		expect(pulled.NEON_REALTIME_URL).toContain("realtime.fake.neon.tech");
		expect(pulled.NEON_AI_GATEWAY_BASE_URL).toContain(BRANCH_ID);
		expect(pulled).not.toHaveProperty("NEON_REALTIME_SECRET");
		expect(pulled).not.toHaveProperty("NEON_AI_GATEWAY_TOKEN");
		expect(api.credentialCreateCalls).toBe(0);
	});

	it.each([
		["false", undefined],
		["true", "https://data.fake.neon.tech/neondb/rest/v1"],
	])("replaces any saved Data API value when neon.ts sets dataApi to %s", async (dataApi, expected) => {
		writePolicy(`export default { auth: true, dataApi: ${dataApi} };\n`);
		writeFileSync(file, "NEON_DATA_API_URL=$APP_DATA_API_URL\n");

		await pull(baseProps(new FakeNeonApi(enabled), cwd), { bundled: true });

		expect(readEnvFile(file).NEON_DATA_API_URL).toBe(expected);
	});

	it("does not write one app's Realtime secret to another app's file", async () => {
		writePolicy('export default { envFiles: [".env.web", ".env.api"] };\n');
		const [web, api] = [join(cwd, ".env.web"), join(cwd, ".env.api")];
		writeFileSync(web, "NEON_REALTIME_URL=old\n");
		writeFileSync(api, "NEON_REALTIME_URL=old\nNEON_REALTIME_SECRET=old\n");

		await pull(baseProps(new FakeNeonApi(enabled), cwd), { bundled: true });

		expect(readEnvFile(web).NEON_REALTIME_URL).toContain("fake.neon.tech");
		expect(readEnvFile(web)).not.toHaveProperty("NEON_REALTIME_SECRET");
		expect(readEnvFile(api).NEON_REALTIME_SECRET).toMatch(/^nrt_live_/);
	});

	it("does not add an enabled service that the file does not have", async () => {
		writePolicy(FUNCTIONS_ONLY_POLICY);

		await pull(baseProps(new FakeNeonApi(enabled), cwd));

		const pulled = readEnvFile(file);
		for (const key of SERVICE_KEYS) expect(pulled).not.toHaveProperty(key);
	});

	it("leaves the file as it is when a service's state cannot be read", async () => {
		await pull(baseProps(new FakeNeonApi(enabled), cwd));
		const before = readFileSync(file, "utf8");
		writePolicy(FUNCTIONS_ONLY_POLICY);
		const api = new FakeNeonApi({
			...enabled,
			getNeonAuth: async () => {
				throw new PlatformError(ErrorCode.ServerError, "HTTP 503", {
					details: { status: 503 },
				});
			},
		});

		await expect(
			pull(baseProps(api, cwd), { bundled: true }),
		).rejects.toThrow("HTTP 503");

		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("keeps an AI Gateway token that shares its credential with Object Storage", async () => {
		const minting = new StorageNeonApi();
		await pull(baseProps(minting, cwd), { implyAiGateway: true });
		const before = readEnvFile(file);
		expect(before.NEON_AI_GATEWAY_TOKEN).toBeDefined();
		writePolicy(FUNCTIONS_ONLY_POLICY);
		const api = new DefaultCredsNeonApi();
		api.credentials.push(...minting.credentials);

		await pull(baseProps(api, cwd), { bundled: true });

		expect(readEnvFile(file)).toEqual(before);
		expect(api.credentials.filter((c) => c.revokedAt)).toEqual([]);
	});

	it("keeps this branch's AI Gateway token when credentials cannot be listed", async () => {
		await pull(baseProps(new FakeNeonApi(), cwd), { implyAiGateway: true });
		const before = readEnvFile(file);
		writePolicy(FUNCTIONS_ONLY_POLICY);

		let result: PullOutcome | undefined;
		const logged = await captureLog(async () => {
			result = await pull(
				baseProps(new UnsupportedCredentialsNeonApi(), cwd),
				{ bundled: true },
			);
		});

		expect(readEnvFile(file)).toEqual(before);
		expect(result).toMatchObject({ skipped: ["ai-gateway"] });
		expect(logged).toContain(
			"Could not reach the AI Gateway's credentials",
		);
	});

	it("keeps an AI Gateway token saved without its base URL when credentials cannot be listed", async () => {
		writePolicy(FUNCTIONS_ONLY_POLICY);
		// A pull of only the Postgres variables of another branch leaves the branch id like this.
		writeFileSync(
			file,
			"NEON_BRANCH_ID=br-other\nNEON_AI_GATEWAY_TOKEN=saved\n",
		);

		await pull(baseProps(new UnsupportedCredentialsNeonApi(), cwd), {
			bundled: true,
		});

		expect(readEnvFile(file).NEON_AI_GATEWAY_TOKEN).toBe("saved");
	});

	it("leaves AWS settings alone while it refreshes the other services", async () => {
		writePolicy(FUNCTIONS_ONLY_POLICY);
		writeFileSync(
			file,
			`AWS_PROFILE=work\nAWS_REGION=eu-west-1\nNEON_AUTH_BASE_URL=${LIVE_AUTH.baseUrl}\n`,
		);
		const api = new StorageNeonApi(enabled);

		await pull(baseProps(api, cwd), { implyAiGateway: true });

		const pulled = readEnvFile(file);
		expect(pulled).toMatchObject({
			AWS_PROFILE: "work",
			AWS_REGION: "eu-west-1",
		});
		expect(pulled).not.toHaveProperty("AWS_ENDPOINT_URL_S3");
		expect(api.createCalls).toBe(0);
	});
});

/** A branch with a bucket and Realtime, both of which carry secrets. */
const realtimeStorageApi = (): StorageNeonApi =>
	new StorageNeonApi({
		getProjectBranchRealtime: async () => ({
			enabled: true,
			pending: false,
			invocationUrl: "https://realtime.fake.neon.tech/v1",
		}),
		getProjectBranchRealtimeSecret: async () => ({
			secret: "nrt_live_1_bundled",
			pending: false,
		}),
	});

describe("autoPullEnvAfterPin (bundled into link / checkout)", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-auto-pull-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("pulls by default, writing the branch vars into .env.local", async () => {
		const result = await autoPullEnvAfterPin({
			...baseProps(new FakeNeonApi(), cwd),
			envPull: true,
		});

		expect(result.status).toBe("written");
		const content = readFileSync(join(cwd, ".env.local"), "utf8");
		expect(content).toMatch(/^DATABASE_URL=/m);
	});

	it("writes a new Nuxt app's vars into a gitignored .env", async () => {
		writeFileSync(join(cwd, "nuxt.config.ts"), "export default {}\n");
		writeFileSync(join(cwd, ".gitignore"), ".env.*\n!.env.example\n");

		const result = await autoPullEnvAfterPin({
			...baseProps(new FakeNeonApi(), cwd),
			envPull: true,
		});

		expect(result.status).toBe("written");
		expect(readEnvFile(join(cwd, ".env")).DATABASE_URL).toBeDefined();
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
		expect(
			readFileSync(join(cwd, ".gitignore"), "utf8").split("\n"),
		).toContain(".env");
	});

	it("pulls when neon.ts function env vars are unset", async () => {
		const key = "NEON_PKGS_UNSET_FN_ENV_AUTOPULL_TEST";
		delete process.env[key];
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { functions: { hello: " +
				`{ name: 'Hello', source: './hello.ts', env: { SECRET: process.env.${key} } } } } };\n`,
		);

		try {
			const result = await autoPullEnvAfterPin({
				...baseProps(new FakeNeonApi(), cwd),
				envPull: true,
			});

			expect(result.status).toBe("written");
			const env = readEnvFile(join(cwd, ".env.local"));
			expect(env.DATABASE_URL).toBeDefined();
			expect(functionBaseUrl("hello", env)).toBe(
				`https://${BRANCH_ID}-hello.compute.fake.neon.tech`,
			);
		} finally {
			delete process.env[key];
		}
	});

	it("skips the pull (writing nothing) when --no-env-pull is passed", async () => {
		const result = await autoPullEnvAfterPin({
			...baseProps(new FakeNeonApi(), cwd),
			envPull: false,
		});

		expect(result).toEqual({ status: "skipped" });
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
		expect(existsSync(join(cwd, ".env"))).toBe(false);
	});

	it("leaves out object storage when the file has its own AWS_* keys, and says so", async () => {
		const own = {
			AWS_ACCESS_KEY_ID: "AKIAOWNKEY",
			AWS_SECRET_ACCESS_KEY: "own-secret",
		};
		writeFileSync(
			join(cwd, ".env"),
			`AWS_ACCESS_KEY_ID=${own.AWS_ACCESS_KEY_ID}\nAWS_SECRET_ACCESS_KEY=${own.AWS_SECRET_ACCESS_KEY}\n`,
		);
		const api = realtimeStorageApi();
		let result: AutoPullResult | undefined;
		const logged = await captureLog(async () => {
			result = await autoPullEnvAfterPin({
				...baseProps(api, cwd),
				envPull: true,
			});
		});

		const env = readEnvFile(join(cwd, ".env"));
		expect(env).toMatchObject({
			...own,
			NEON_REALTIME_SECRET: "nrt_live_1_bundled",
		});
		expect(env).not.toHaveProperty("AWS_ENDPOINT_URL_S3");
		expect(api.createCalls).toBe(0);
		expect(result).toMatchObject({
			status: "written",
			withheld: ["object-storage"],
		});
		expect(stripAnsi(logged)).toContain(
			"Not pulled      Object Storage, to keep the AWS_* variables already in .env. Use `neon env pull -s object-storage` to replace them.",
		);
	});

	it.each([
		["an AWS profile", "AWS_PROFILE=work\nAWS_REGION=eu-west-1\n"],
		[
			"another provider's endpoint",
			"AWS_ENDPOINT_URL_S3=https://acct.r2.cloudflarestorage.com\nAWS_REGION=auto\n",
		],
		[
			"an AWS access key",
			"AWS_ACCESS_KEY_ID=AKIAOWNKEY\nAWS_SECRET_ACCESS_KEY=own-secret\n",
		],
	])("leaves out object storage when the file has %s", async (_, aws) => {
		const file = join(cwd, ".env");
		for (const opts of [{ bundled: true }, { implyAiGateway: true }]) {
			writeFileSync(file, aws);

			const result = await pull(
				baseProps(realtimeStorageApi(), cwd),
				opts,
			);

			expect(readFileSync(file, "utf8")).toContain(aws);
			expect(readEnvFile(file).NEON_REALTIME_SECRET).toBeDefined();
			expect(result).toMatchObject({ withheld: ["object-storage"] });
		}
	});

	it.each([
		[
			"--file",
			{ file: join("my app", ".env.local") },
			"my app/.env.local",
			"",
		],
		[
			"--context-file",
			{ contextFile: join("my app", ".neon") },
			"my app/.env.local",
			` --project-id ${PROJECT_ID} --branch ${BRANCH_ID}`,
		],
		[
			"a second --context-file next to .neon",
			{ contextFile: ".neon.other" },
			undefined,
			` --project-id ${PROJECT_ID} --branch ${BRANCH_ID}`,
		],
	])("prints a command that replaces the AWS_* variables in the file that %s named", async (_, flags, named, branchFlags) => {
		mkdirSync(join(cwd, "my app"));
		writeFileSync(join(cwd, ".neon"), "{}");
		const file = join(cwd, named ?? ".env.local");
		writeFileSync(file, "AWS_PROFILE=work\n");
		const api = realtimeStorageApi();

		const logged = await captureLog(async () => {
			await pull({ ...baseProps(api, cwd), ...flags }, { bundled: true });
		});

		expect(stripAnsi(logged)).toContain(
			`Use \`neon env pull -s object-storage${branchFlags}${named ? ` --file '${named}'` : ""}\` to replace them`,
		);
		const printed = ["pull", "-s", "object-storage"];
		await builder(yargs().exitProcess(false)).parseAsync(
			[...printed, ...(named ? ["--file", named] : [])],
			baseProps(api, cwd),
		);
		expect(readEnvFile(file).AWS_ENDPOINT_URL_S3).toBe(
			`https://${BRANCH_ID}.storage.fake.neon.tech`,
		);
	});

	it.each([
		["missing/.env", "does not exist"],
		["package.json/.env", "is not a directory"],
		["dangling/.env", "does not exist"],
	])("creates no credential for --file %s, whose directory %s", async (file, problem) => {
		writeFileSync(join(cwd, "package.json"), "{}");
		mkdirSync(join(cwd, "dangling"));
		symlinkSync(join(cwd, "gone", ".env"), join(cwd, "dangling", ".env"));
		const api = new StorageNeonApi();
		await expect(pull({ ...baseProps(api, cwd), file })).rejects.toThrow(
			problem,
		);
		expect(api.createCalls).toBe(0);
	});

	it("writes through a --file symlink whose target does not exist yet", async () => {
		symlinkSync(".env.shared", join(cwd, ".env.link"));
		await pull({
			...baseProps(new StorageNeonApi(), cwd),
			file: ".env.link",
		});
		expect(
			readEnvFile(join(cwd, ".env.shared")).AWS_ACCESS_KEY_ID,
		).toBeDefined();
	});

	it("uses the shell's key pair when the file has only its id and Neon can't show the secret", async () => {
		const api = new StorageNeonApi();
		await api.createCredential(PROJECT_ID, BRANCH_ID, {
			name: "app",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});
		api.revealCredential = async () => {
			throw new PlatformError(ErrorCode.Conflict, "secret unavailable");
		};
		const file = join(cwd, ".env.local");
		writeFileSync(file, "AWS_ACCESS_KEY_ID=cred-fake-0001\n");
		vi.stubEnv("AWS_ACCESS_KEY_ID", "cred-fake-0001");
		vi.stubEnv("AWS_SECRET_ACCESS_KEY", "shell-secret");
		try {
			await pull({
				...baseProps(api, cwd),
				services: ["object-storage"],
			});
		} finally {
			vi.unstubAllEnvs();
		}

		expect(readEnvFile(file)).toMatchObject({
			AWS_ACCESS_KEY_ID: "cred-fake-0001",
			AWS_SECRET_ACCESS_KEY: "shell-secret",
		});
		expect(api.createCalls).toBe(1);
	});

	it("fills empty AWS_* placeholders with object storage", async () => {
		writeFileSync(
			join(cwd, ".env"),
			"AWS_ACCESS_KEY_ID=\nAWS_SECRET_ACCESS_KEY=\nAWS_BUCKET=\n",
		);
		let result: AutoPullResult | undefined;
		const logged = await captureLog(async () => {
			result = await autoPullEnvAfterPin({
				...baseProps(realtimeStorageApi(), cwd),
				envPull: true,
			});
		});

		const env = readEnvFile(join(cwd, ".env"));
		expect(env.AWS_ACCESS_KEY_ID).not.toBe("");
		expect(env.AWS_ENDPOINT_URL_S3).toBe(
			`https://${BRANCH_ID}.storage.fake.neon.tech`,
		);
		expect(result).not.toHaveProperty("withheld");
		expect(stripAnsi(logged)).not.toContain("Not pulled");
	});

	it("keeps object storage and Realtime an explicit pull wrote", async () => {
		const api = realtimeStorageApi();
		await captureLog(async () => {
			await pull(baseProps(api, cwd));
		});
		const pulled = readEnvFile(join(cwd, ".env.local"));
		expect(pulled.AWS_ACCESS_KEY_ID).toBeDefined();

		await captureLog(async () => {
			await autoPullEnvAfterPin({
				...baseProps(api, cwd),
				envPull: true,
			});
		});

		const env = readEnvFile(join(cwd, ".env.local"));
		for (const key of [
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_ENDPOINT_URL_S3",
			"NEON_REALTIME_URL",
			"NEON_REALTIME_SECRET",
		]) {
			expect(env[key]).toBe(pulled[key]);
		}
		expect(api.createCalls).toBe(1);
	});

	it.each([
		["withheld", () => new DefaultCredsNeonApi(), []],
		[
			"not discovered",
			() =>
				new (class extends DefaultCredsNeonApi {
					override async listBranchBuckets(): Promise<
						NeonBucketSnapshot[]
					> {
						throw new PlatformError(
							ErrorCode.FeatureUnavailable,
							"Object storage isn't available for this Neon project.",
						);
					}
				})(),
			[`AWS_ENDPOINT_URL_S3=https://${BRANCH_ID}.storage.fake.neon.tech`],
		],
	])("does not revoke a credential whose %s storage keys stay in the file", async (_, makeApi, endpoint) => {
		const api = makeApi();
		api.credentials.push({
			tokenId: "cred-fake-0001",
			tokenIdShort: "credfake0001",
			name: "neon-env main",
			scopes: ["storage:read", "storage:write", "ai_gateway:invoke"],
			principalType: "user",
			branchId: BRANCH_ID,
			createdAt: "2026-01-01T00:00:00Z",
		});
		writeFileSync(
			join(cwd, ".env"),
			[
				"AWS_ACCESS_KEY_ID=cred-fake-0001",
				`AWS_SECRET_ACCESS_KEY=${"s3secret1".padEnd(64, "0")}`,
				...endpoint,
				"NEON_AI_GATEWAY_TOKEN=nt_live_credfake0001_secret",
				"",
			].join("\n"),
		);

		await captureLog(async () => {
			await autoPullEnvAfterPin({
				...baseProps(api, cwd),
				envPull: true,
			});
		});

		expect(readEnvFile(join(cwd, ".env")).AWS_ACCESS_KEY_ID).toBe(
			"cred-fake-0001",
		);
		expect(
			api.credentials.find((c) => c.tokenId === "cred-fake-0001")
				?.revokedAt,
		).toBeUndefined();
	});

	it("degrades a pull failure to a warning instead of throwing (the pin still stands)", async () => {
		const result = await autoPullEnvAfterPin({
			...baseProps(new UnreachableNeonApi(), cwd),
			envPull: true,
		});

		expect(result.status).toBe("failed");
		// Nothing is written when the pull fails before resolving any vars.
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	describe("when neon.ts declares resources the branch does not have yet", () => {
		const PIPELINE_POLICY =
			"export default {\n" +
			"  functions: { pipeline: { name: 'CSV Pipeline', source: './index.ts' } },\n" +
			"  triggers: {\n" +
			"    'nightly-report': { type: 'schedule', function: 'pipeline', cron: '0 4 * * *', functionPath: '/report' },\n" +
			"    'ingest-uploads': { type: 'storage_object_created', function: 'pipeline', bucket: 'pipeline-data', prefix: 'uploads/', functionPath: '/ingest' },\n" +
			"  },\n" +
			"  buckets: { 'pipeline-data': {} },\n" +
			"};\n";
		const PREVIOUS_BRANCH_ENV =
			`DATABASE_URL=${withTestUserinfo("postgresql://br-previous-pooler.fake.neon.tech/neondb", "neondb_owner")}\n` +
			"NEON_BRANCH=dev\n" +
			"NEON_BRANCH_ID=br-previous\n" +
			"NEON_AUTH_BASE_URL=https://auth-previous.fake.neon.tech\n" +
			"AWS_ACCESS_KEY_ID=cred-previous\n" +
			"AWS_ENDPOINT_URL_S3=https://br-previous.storage.fake.neon.tech\n" +
			"APP_SECRET=keep-me\n";

		it("replaces the previous branch's env with this branch's and names what to deploy", async () => {
			writeFileSync(join(cwd, "neon.ts"), PIPELINE_POLICY);
			writeFileSync(join(cwd, ".env.local"), PREVIOUS_BRANCH_ENV);

			let result: Awaited<ReturnType<typeof autoPullEnvAfterPin>> = {
				status: "skipped",
			};
			const logged = stripAnsi(
				await captureLog(async () => {
					result = await autoPullEnvAfterPin({
						...baseProps(new FakeNeonApi(), cwd),
						envPull: true,
					});
				}),
			);

			expect(result).toMatchObject({
				status: "written",
				undeployed: ["bucket:pipeline-data"],
			});
			const env = readEnvFile(join(cwd, ".env.local"));
			expect(env.DATABASE_URL).toContain(`${BRANCH_ID}-pooler`);
			expect(env.NEON_BRANCH).toBe(BRANCH_NAME);
			expect(env.NEON_BRANCH_ID).toBe(BRANCH_ID);
			expect(env.NEON_AUTH_BASE_URL).toBeUndefined();
			expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
			expect(env.AWS_ENDPOINT_URL_S3).toBeUndefined();
			expect(env.APP_SECRET).toBe("keep-me");
			expect(logged).toContain(
				"Not deployed    bucket pipeline-data, declared in neon.ts. " +
					"Run `neon deploy` to provision it and pull its variables.",
			);
			expect(logged).toContain(
				"WARNING: Removed AWS_ACCESS_KEY_ID, AWS_ENDPOINT_URL_S3 from .env.local: " +
					"they are Object Storage credentials for branch br-previous, and this " +
					`pull wrote none for ${BRANCH_ID}.`,
			);
			expect(logged).not.toContain("trigger:");
			expect(logged).not.toContain("pulling its Neon env vars failed");
		});

		it("writes the function host suffix when neon.ts declares no functions", async () => {
			writeFileSync(
				join(cwd, "neon.ts"),
				"export default { buckets: { 'pipeline-data': {} } };\n",
			);

			await autoPullEnvAfterPin({
				...baseProps(new FakeNeonApi(), cwd),
				envPull: true,
			});

			const env = readEnvFile(join(cwd, ".env.local"));
			expect(env.DATABASE_URL).toBeDefined();
			expect(env.NEON_FUNCTION_HOST_SUFFIX).toBeDefined();
		});

		it("still pulls object storage when one declared bucket exists", async () => {
			writeFileSync(
				join(cwd, "neon.ts"),
				"export default { buckets: { assets: {}, uploads: {} } };\n",
			);

			writeFileSync(
				join(cwd, ".env.local"),
				"AWS_ACCESS_KEY_ID=cred-previous\n",
			);

			let result: Awaited<ReturnType<typeof autoPullEnvAfterPin>> = {
				status: "skipped",
			};
			const logged = stripAnsi(
				await captureLog(async () => {
					result = await autoPullEnvAfterPin({
						...baseProps(new StorageNeonApi(), cwd),
						envPull: true,
					});
				}),
			);

			expect(result).toMatchObject({
				status: "written",
				undeployed: ["bucket:uploads"],
			});
			const env = readEnvFile(join(cwd, ".env.local"));
			expect(env.AWS_ACCESS_KEY_ID).toBe("cred-fake-0001");
			expect(env.AWS_SECRET_ACCESS_KEY).toBeDefined();
			expect(logged).toContain("Not deployed    bucket uploads");
			expect(logged).not.toContain(
				"Object Storage credentials for branch",
			);
		});

		it("an explicit env pull writes the branch's env and names what to deploy", async () => {
			writeFileSync(join(cwd, "neon.ts"), PIPELINE_POLICY);
			writeFileSync(join(cwd, ".env.local"), PREVIOUS_BRANCH_ENV);

			let result: Awaited<ReturnType<typeof pull>> = { status: "empty" };
			const logged = stripAnsi(
				await captureLog(async () => {
					result = await pull(baseProps(new FakeNeonApi(), cwd), {
						announce: true,
					});
				}),
			);

			expect(result).toMatchObject({
				status: "written",
				undeployed: ["bucket:pipeline-data"],
			});
			const env = readEnvFile(join(cwd, ".env.local"));
			expect(env.NEON_BRANCH_ID).toBe(BRANCH_ID);
			expect(env.APP_SECRET).toBe("keep-me");
			expect(logged).toContain(
				"Not deployed    bucket pipeline-data, declared in neon.ts. " +
					"Run `neon deploy` to provision it and pull its variables.",
			);
		});

		it("does not call the user's own AWS_* keys stale", async () => {
			writeFileSync(join(cwd, "neon.ts"), PIPELINE_POLICY);
			writeFileSync(
				join(cwd, ".env.local"),
				"AWS_ACCESS_KEY_ID=AKIAOWN\nAWS_ENDPOINT_URL_S3=https://s3.us-east-1.amazonaws.com\n",
			);

			const logged = stripAnsi(
				await captureLog(async () => {
					await pull(baseProps(new FakeNeonApi(), cwd));
				}),
			);

			expect(logged).toContain("Not deployed    bucket pipeline-data");
			expect(logged).not.toContain(
				"Object Storage credentials for branch",
			);
			expect(readEnvFile(join(cwd, ".env.local")).AWS_ACCESS_KEY_ID).toBe(
				"AKIAOWN",
			);
		});
	});

	describe("when the branch's bucket list has no buckets", () => {
		class UnavailableBucketsApi extends FakeNeonApi {
			override async listBranchBuckets(): Promise<never> {
				throw new PlatformError(
					ErrorCode.FeatureUnavailable,
					"Object storage (buckets) isn't available for this Neon project.",
					{
						details: {
							status: 503,
							neonMessage:
								"object storage not available for this project",
							requestId: "req-buckets-1",
						},
					},
				);
			}
		}
		const storageEnv = (branch: string): string =>
			`AWS_ACCESS_KEY_ID=cred-${branch}\n` +
			`AWS_SECRET_ACCESS_KEY=secret-${branch}\n` +
			`AWS_ENDPOINT_URL_S3=https://${branch}.storage.c-1.us-east-2.aws.neon.tech\n` +
			"AWS_REGION=us-east-2\n";

		it("removes another branch's credentials and names the bucket response", async () => {
			writeFileSync(join(cwd, ".env.local"), storageEnv("br-parent"));

			let result: Awaited<ReturnType<typeof autoPullEnvAfterPin>> = {
				status: "skipped",
			};
			const logged = stripAnsi(
				await captureLog(async () => {
					result = await autoPullEnvAfterPin({
						...baseProps(new UnavailableBucketsApi(), cwd),
						envPull: true,
					});
				}),
			);

			expect(result).toMatchObject({
				status: "written",
				files: [
					{
						staleStorage: {
							branchId: "br-parent",
							noBuckets: {
								failed: {
									status: 503,
									neonMessage:
										"object storage not available for this project",
									requestId: "req-buckets-1",
								},
							},
						},
					},
				],
			});
			const env = readEnvFile(join(cwd, ".env.local"));
			expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
			expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(env.AWS_ENDPOINT_URL_S3).toBeUndefined();
			expect(env.AWS_REGION).toBe("us-east-2");
			expect(logged).toContain(
				"WARNING: Removed AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3 " +
					"from .env.local: they are Object Storage credentials for branch br-parent, " +
					`and the bucket list for ${BRANCH_ID} failed with HTTP 503 (request id req-buckets-1): ` +
					'"object storage not available for this project".',
			);
			expect(logged).not.toMatch(/^\s+Removed/m);
		});

		it("keeps this branch's own credentials", async () => {
			writeFileSync(join(cwd, ".env.local"), storageEnv(BRANCH_ID));

			const logged = stripAnsi(
				await captureLog(async () => {
					await pull(baseProps(new FakeNeonApi(), cwd));
				}),
			);

			expect(readEnvFile(join(cwd, ".env.local")).AWS_ACCESS_KEY_ID).toBe(
				`cred-${BRANCH_ID}`,
			);
			expect(logged).not.toContain(
				"Object Storage credentials for branch",
			);
		});
	});
});

it("neon dev --env passes the selected file's key to the Function without issuing one", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "neonctl-dev-key-"));
	try {
		const api = new DefaultCredsNeonApi();
		const app = new StorageNeonApi();
		const issued = await app.createCredential(PROJECT_ID, BRANCH_ID, {
			name: "app",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});
		writeFileSync(
			join(cwd, ".env"),
			`AWS_ACCESS_KEY_ID=${issued.tokenId}\nAWS_SECRET_ACCESS_KEY=${issued.s3SecretAccessKey}\n`,
		);
		await pull({ ...baseProps(api, cwd), file: ".env.staging" });
		api.credentials.push(...app.credentials);
		const selected = readEnvFile(join(cwd, ".env.staging"));
		expect(selected.AWS_ACCESS_KEY_ID).toBe(STORAGE_DEFAULT_TOKEN_ID);
		const shell = { AWS_ACCESS_KEY_ID: issued.tokenId };
		const context = devEnvContext(
			{ ...baseProps(api, cwd), env: ".env.staging" },
			BRANCH_ID,
			cwd,
			shell,
		);
		expect(context.env[1]).toBe(shell);
		const { vars } = await resolveDevEnv({ ...context, api });
		const [unit] = await planFunctionsToUnits(
			[
				{
					slug: "hello",
					name: "Hello",
					source: "hello.ts",
					port: 8787,
					env: {},
				},
			],
			vars,
			8787,
		);
		expect(unit?.childEnv.AWS_ACCESS_KEY_ID).toBe(STORAGE_DEFAULT_TOKEN_ID);
		expect(unit?.childEnv.AWS_SECRET_ACCESS_KEY).toBe(
			selected.AWS_SECRET_ACCESS_KEY,
		);
		expect(api.createCalls).toBe(0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

describe("the env of a deploy.after hook", () => {
	let cwd: string;
	let hookEnvs: HookEnv[];
	const deploy = async (
		api: FakeNeonApi,
		opts: { envPull?: boolean; envFiles?: string[]; env?: string } = {},
	): Promise<string> => {
		const config = join(cwd, "neon.ts");
		writeFileSync(
			config,
			`export default {
				buckets: { assets: {} },
				aiGateway: true,
				envFiles: ${JSON.stringify(opts.envFiles ?? [".env.local"])},
				experimental: { hooks: { deploy: {
					after: ({ env }) => { globalThis.__hookEnvs.push(env); },
				} } },
			};\n`,
		);
		return await captureLog(async () => {
			await applyCmd({
				...baseProps(api, cwd),
				config,
				...(opts.env ? { env: opts.env } : {}),
				envPull: opts.envPull ?? true,
			});
		});
	};
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-hook-env-"));
		hookEnvs = [];
		Object.assign(globalThis, { __hookEnvs: hookEnvs });
	});
	afterEach(() => {
		Reflect.deleteProperty(globalThis, "__hookEnvs");
		rmSync(cwd, { recursive: true, force: true });
	});

	it.each([
		true,
		false,
	])("has the key the pull created, without a second one (env pull: %s)", async (envPull) => {
		const api = new StorageNeonApi();

		await deploy(api, { envPull });
		await deploy(api, { envPull });

		expect(api.createCalls).toBe(1);
		expect(hookEnvs).toHaveLength(2);
		for (const env of hookEnvs) {
			expect(env.storage?.accessKeyId).toBe(api.credentials[0]?.tokenId);
			expect(env.aiGateway?.apiKey).toBeDefined();
		}
	}, 20_000);

	it("has the key that the pull kept, without creating one when the branch has no default", async () => {
		const api = new StorageNeonApi();
		const issued = await api.createCredential(PROJECT_ID, BRANCH_ID, {
			name: "app",
			scopes: ["storage:read", "storage:write", "ai_gateway:invoke"],
			principalType: "user",
		});
		writeFileSync(
			join(cwd, ".env.local"),
			`AWS_ACCESS_KEY_ID=${issued.tokenId}\nAWS_SECRET_ACCESS_KEY=${issued.s3SecretAccessKey}\nNEON_AI_GATEWAY_TOKEN=${issued.apiToken}\n`,
		);

		await deploy(api);

		expect(hookEnvs[0]?.storage?.accessKeyId).toBe(issued.tokenId);
		expect(hookEnvs[0]?.aiGateway?.apiKey).toBe(issued.apiToken);
		expect(api.createCalls).toBe(1);
	});

	it.each([
		{ envPull: true, complete: true },
		{ envPull: false, complete: true },
		{ envPull: true, complete: false },
		{ envPull: false, complete: false },
	])("keeps --env and shell pairs separate on a 409 (pull: $envPull, complete file: $complete)", async ({
		envPull,
		complete,
	}) => {
		const api = new DefaultCredsNeonApi();
		const app = crypto.randomUUID();
		const secret = crypto.randomUUID();
		const fallback = await api.revealCredential(
			PROJECT_ID,
			BRANCH_ID,
			STORAGE_DEFAULT_TOKEN_ID,
		);
		api.credentials.push({
			...api.credentials[0]!,
			tokenId: app,
			tokenIdShort: app.slice(0, 12),
			name: "app",
		});
		const reveal = api.revealCredential.bind(api);
		api.revealCredential = async (...args) => {
			if (args[2] === app)
				throw new PlatformError(
					ErrorCode.Conflict,
					"secret unavailable",
				);
			return reveal(...args);
		};
		const env = join(cwd, ".env.staging");
		writeFileSync(
			env,
			`AWS_ACCESS_KEY_ID=${app}\n${complete ? `AWS_SECRET_ACCESS_KEY=${secret}\n` : ""}`,
		);
		vi.stubEnv("AWS_ACCESS_KEY_ID", undefined);
		vi.stubEnv("AWS_SECRET_ACCESS_KEY", crypto.randomUUID());
		try {
			await deploy(api, { envPull, env });
		} finally {
			vi.unstubAllEnvs();
		}

		const accessKeyId = complete ? app : fallback.tokenId;
		const secretAccessKey = complete ? secret : fallback.s3SecretAccessKey;
		expect(hookEnvs[0]?.storage).toMatchObject({
			accessKeyId,
			secretAccessKey,
		});
		const target = join(cwd, ".env.local");
		if (envPull) {
			expect(readEnvFile(target)).toMatchObject({
				AWS_ACCESS_KEY_ID: accessKeyId,
				AWS_SECRET_ACCESS_KEY: secretAccessKey,
			});
		} else {
			expect(existsSync(target)).toBe(false);
		}
		expect(api.createCalls).toBe(0);
	});

	it("has the key in the process env when the pull is skipped", async () => {
		const api = new StorageNeonApi();
		const issued = await api.createCredential(PROJECT_ID, BRANCH_ID, {
			name: "app",
			scopes: ["storage:read", "storage:write", "ai_gateway:invoke"],
			principalType: "user",
		});
		vi.stubEnv("AWS_ACCESS_KEY_ID", issued.tokenId);
		vi.stubEnv("NEON_AI_GATEWAY_TOKEN", issued.apiToken);
		try {
			await deploy(api, { envPull: false });
		} finally {
			vi.unstubAllEnvs();
		}

		expect(hookEnvs[0]?.storage?.accessKeyId).toBe(issued.tokenId);
		expect(hookEnvs[0]?.aiGateway?.apiKey).toBe(issued.apiToken);
		expect(api.createCalls).toBe(1);
	});

	it.each([
		["storage", "Default object storage credential"],
		["aiGateway", "Default AI gateway credential"],
	] as const)("gets nothing for %s when its credential fails and one is created for the other service", async (service, name) => {
		const api = new DefaultCredsNeonApi();
		const failing = api.credentials.find((c) => c.name === name);
		api.credentials.splice(0, 2, ...(failing ? [failing] : []));
		api.revealCredential = async () => {
			throw new PlatformError(ErrorCode.ServerError, "HTTP 503");
		};

		await deploy(api, { envPull: false });

		const other = service === "storage" ? "aiGateway" : "storage";
		expect(hookEnvs[0]).not.toHaveProperty(service);
		expect(hookEnvs[0]).toHaveProperty(other);
		expect(api.createCalls).toBe(1);
	});

	it("leaves a shell hook without another branch's variables when credentials cannot be read", async () => {
		const api = new StorageNeonApi();
		api.listCredentials = async () => {
			throw new PlatformError(ErrorCode.ServerError, "HTTP 503");
		};
		const config = join(cwd, "neon.ts");
		const script = join(cwd, "hook.mjs");
		const output = join(cwd, "hook.json");
		writeFileSync(
			script,
			`import { writeFileSync } from "node:fs";
			const { DATABASE_URL, AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID } = process.env;
			writeFileSync(${JSON.stringify(output)}, JSON.stringify([Boolean(DATABASE_URL), AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID]));\n`,
		);
		writeFileSync(
			config,
			`export default {
				buckets: { assets: {} },
				experimental: { hooks: { deploy: { after: ${JSON.stringify(`node ${script}`)} } } },
			};\n`,
		);
		vi.stubEnv("AWS_ENDPOINT_URL_S3", "https://br-previous.storage.fake");
		vi.stubEnv("AWS_ACCESS_KEY_ID", "cred-previous");
		try {
			await applyCmd({ ...baseProps(api, cwd), config, envPull: true });
		} finally {
			vi.unstubAllEnvs();
		}

		expect(JSON.parse(readFileSync(output, "utf8"))).toEqual([
			true,
			null,
			null,
		]);
	});

	it("has the current AI Gateway token after the default was rotated", async () => {
		const api = new DefaultCredsNeonApi();
		await deploy(api);
		const reveal = api.revealCredential.bind(api);
		const rotated = crypto.randomUUID();
		api.revealCredential = async (...args) => {
			const current = await reveal(...args);
			return current.tokenId === GATEWAY_DEFAULT_TOKEN_ID
				? { ...current, apiToken: rotated }
				: current;
		};

		await deploy(api);

		expect(hookEnvs[1]?.aiGateway?.apiKey).toBe(rotated);
	}, 20_000);

	it("has the Postgres variables, and no key is created, after a pull that could not write", async () => {
		const api = new StorageNeonApi();

		const logged = await deploy(api, { envFiles: ["missing/.env"] });

		expect(hookEnvs).toHaveLength(1);
		expect(hookEnvs[0]?.postgres.databaseUrl).toBe(POOLED_DATABASE_URL);
		expect(hookEnvs[0]).not.toHaveProperty("storage");
		expect(hookEnvs[0]).not.toHaveProperty("aiGateway");
		expect(api.createCalls).toBe(0);
		expect(logged).toContain(
			"The after hook runs without Object Storage variables",
		);
	});

	it("has the Object Storage key when only the AI Gateway has no credential", async () => {
		const api = new DefaultCredsNeonApi();
		api.credentials.splice(1, 1);
		vi.stubEnv("AWS_REGION", "eu-west-1");
		vi.stubEnv("NEON_AI_GATEWAY_TOKEN", "previous");
		try {
			const logged = await deploy(api, { envFiles: ["missing/.env"] });

			expect(hookEnvs[0]?.storage?.accessKeyId).toBe(
				STORAGE_DEFAULT_TOKEN_ID,
			);
			expect(hookEnvs[0]).not.toHaveProperty("aiGateway");
			expect(process.env.AWS_REGION).toBe("eu-west-1");
			expect(process.env.NEON_AI_GATEWAY_TOKEN).toBeUndefined();
			expect(logged).toContain(
				"The after hook runs without AI Gateway variables",
			);
			expect(api.createCalls).toBe(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("has the Postgres variables when credentials cannot be read", async () => {
		const api = new StorageNeonApi();
		api.listCredentials = async () => {
			throw new PlatformError(ErrorCode.ServerError, "HTTP 503");
		};

		await deploy(api);

		expect(hookEnvs).toHaveLength(1);
		expect(hookEnvs[0]?.postgres.databaseUrl).toBe(POOLED_DATABASE_URL);
		expect(api.createCalls).toBe(0);
	});
});

describe("env pull with envFiles in neon.ts", () => {
	const ENV_FILES = [
		"apps/web/.env.local",
		"apps/api/.env.local",
		"packages/database/.env",
	];
	let cwd: string;
	let outside: string;
	const writePolicy = (fields: string): void => {
		writeFileSync(join(cwd, "neon.ts"), `export default { ${fields} };\n`);
	};
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-files-"));
		outside = mkdtempSync(join(tmpdir(), "neonctl-env-files-outside-"));
		for (const dir of ["apps/web", "apps/api", "packages/database"]) {
			mkdirSync(join(cwd, dir), { recursive: true });
		}
		writePolicy(`envFiles: ${JSON.stringify(ENV_FILES)}`);
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	it("writes the same Neon variables to every entry, keeping each file's other lines", async () => {
		writeFileSync(
			join(cwd, "apps/web/.env.local"),
			"APP_NAME=web\nDATABASE_URL=postgresql://127.0.0.1:1/stale\n",
		);

		const logged = stripAnsi(
			await captureLog(async () => {
				await pull(baseProps(new FakeNeonApi(), cwd));
			}),
		);

		const [web, api, database] = ENV_FILES.map((file) =>
			readEnvFile(join(cwd, file)),
		);
		expect(api?.DATABASE_URL).toContain(`${BRANCH_ID}-pooler`);
		expect(database).toEqual(api);
		expect(web).toEqual({ APP_NAME: "web", ...api });
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
		expect(logged).toContain(
			[
				"Pulled 5 Neon variables into 3 files",
				"  Files           apps/web/.env.local",
				"                  apps/api/.env.local",
				"                  packages/database/.env",
			].join("\n"),
		);
	});

	it("prunes stale Neon variables in each file on its own", async () => {
		writeFileSync(
			join(cwd, "apps/api/.env.local"),
			"NEON_AUTH_BASE_URL=https://auth-previous.fake.neon.tech\nAPI_PORT=4000\n",
		);

		const logged = stripAnsi(
			await captureLog(async () => {
				await pull(baseProps(new FakeNeonApi(), cwd));
			}),
		);

		const api = readEnvFile(join(cwd, "apps/api/.env.local"));
		expect(api).not.toHaveProperty("NEON_AUTH_BASE_URL");
		expect(api.API_PORT).toBe("4000");
		expect(logged).toContain(
			"Removed         NEON_AUTH_BASE_URL from apps/api/.env.local (not produced by this pull)",
		);
	});

	it("writes only the --file target", async () => {
		const logged = stripAnsi(
			await captureLog(async () => {
				await pull({
					...baseProps(new FakeNeonApi(), cwd),
					file: ".env.only",
				});
			}),
		);

		expect(readEnvFile(join(cwd, ".env.only")).DATABASE_URL).toBeDefined();
		for (const file of ENV_FILES) {
			expect(existsSync(join(cwd, file))).toBe(false);
		}
		expect(logged).toContain("Pulled 5 Neon variables into .env.only");
	});

	it.each([
		["--service", { services: ["postgres" as const] }],
		["--env", { envKeys: ["DATABASE_URL" as const] }],
	])("writes only the default file for %s, which ignores neon.ts", async (_, selection) => {
		await captureLog(async () => {
			await pull({ ...baseProps(new FakeNeonApi(), cwd), ...selection });
		});

		expect(readEnvFile(join(cwd, ".env.local")).DATABASE_URL).toBeDefined();
		for (const file of ENV_FILES) {
			expect(existsSync(join(cwd, file))).toBe(false);
		}
	});

	it("resolves entries against the --config file's directory", async () => {
		mkdirSync(join(cwd, "infra"));
		writeFileSync(
			join(cwd, "infra/neon.ts"),
			'export default { envFiles: [".env.local"] };\n',
		);

		await captureLog(async () => {
			await pull({
				...baseProps(new FakeNeonApi(), cwd),
				config: join(cwd, "infra/neon.ts"),
			});
		});

		expect(
			readEnvFile(join(cwd, "infra/.env.local")).DATABASE_URL,
		).toBeDefined();
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it.each([
		[
			"a directory that does not exist",
			() =>
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/docs/.env"]',
				),
			/Cannot write envFiles entry "apps\/docs\/\.env" in .*neon\.ts: directory .*apps\/docs does not exist\. Fix it, or remove the entry from envFiles\./,
		],
		[
			"a symlink that leads outside the neon.ts directory",
			() => {
				symlinkSync(outside, join(cwd, "apps/linked"));
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/linked/.env"]',
				);
			},
			/Cannot write envFiles entry "apps\/linked\/\.env" in .*neon\.ts: .*apps\/linked resolves to .*, outside /,
		],
		[
			"a symlink to a missing file outside it",
			() => {
				symlinkSync(
					join(outside, ".env"),
					join(cwd, "apps/api/.env.local"),
				);
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/api/.env.local"]',
				);
			},
			/Cannot write envFiles entry "apps\/api\/\.env\.local" in .*neon\.ts: .*apps\/api\/\.env\.local is a symlink to a missing file/,
		],
		[
			"an entry under a regular file",
			() => {
				writeFileSync(join(cwd, "apps/README"), "");
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/README/.env"]',
				);
			},
			/Cannot write envFiles entry "apps\/README\/\.env" in .*neon\.ts: .*apps\/README is not a directory/,
		],
		[
			"an entry that is a directory",
			() => {
				mkdirSync(join(cwd, "apps/api/.env.local"));
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/api/.env.local"]',
				);
			},
			/Cannot write envFiles entry "apps\/api\/\.env\.local" in .*neon\.ts: .*apps\/api\/\.env\.local is a directory/,
		],
		[
			"a directory it cannot write to",
			() => {
				mkdirSync(join(cwd, "apps/locked"), { mode: 0o555 });
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/locked/.env"]',
				);
			},
			/Cannot write envFiles entry "apps\/locked\/\.env" in .*neon\.ts: .*apps\/locked is not writable/,
		],
		[
			"the neon.ts itself",
			() => writePolicy('envFiles: ["apps/web/.env.local", "neon.ts"]'),
			/Cannot write envFiles entry "neon\.ts" in .*neon\.ts: .*neon\.ts is not a dotenv file/,
		],
		[
			"the .neon context file",
			() => writePolicy('envFiles: ["apps/web/.env.local", ".neon"]'),
			/Cannot write envFiles entry "\.neon" in .*neon\.ts: .*\.neon is not a dotenv file/,
		],
		[
			"a .gitignore",
			() =>
				writePolicy(
					'envFiles: ["apps/web/.env.local", "apps/api/.gitignore"]',
				),
			/Cannot write envFiles entry "apps\/api\/\.gitignore" in .*neon\.ts: .*\.gitignore is not a dotenv file/,
		],
		[
			"a path that escapes it",
			() => writePolicy('envFiles: ["../.env"]'),
			/envFiles\[0\]: "\.\.\/\.env" leaves the directory that holds neon\.ts; list paths inside it/,
		],
		[
			"a function that returns a path that escapes it",
			() =>
				writePolicy('envFiles: (branch) => ["../.env." + branch.name]'),
			/envFiles\[0\] for branch "main": "\.\.\/\.env\.main" leaves the directory that holds neon\.ts; list paths inside it/,
		],
	])("fails on %s before minting a credential or writing any file", async (_, setup, message) => {
		setup();
		writeFileSync(
			join(cwd, "neon.ts"),
			readFileSync(join(cwd, "neon.ts"), "utf8").replace(
				"export default { ",
				"export default { buckets: { assets: {} }, ",
			),
		);
		const api = new StorageNeonApi();

		await expect(pull(baseProps(api, cwd))).rejects.toThrow(message);

		expect(api.createCalls).toBe(0);
		for (const file of [
			join(cwd, "apps/web/.env.local"),
			join(cwd, "apps/api/.env.local"),
			join(outside, ".env"),
		]) {
			expect(existsSync(file) && statSync(file).isFile()).toBe(false);
		}
	});

	describe("when the API reports no Auth URL", () => {
		const otherUrl = "https://auth-other.fake.neon.tech";
		const { baseUrl: liveUrl, ...withoutUrl } = LIVE_AUTH;
		const urlsAfterPull = async (
			saved: readonly string[],
			policy = "",
			jwksUrl = LIVE_AUTH.jwksUrl,
		): Promise<(string | undefined)[]> => {
			writePolicy(`${policy}envFiles: ${JSON.stringify(ENV_FILES)}`);
			saved.forEach((content, index) => {
				writeFileSync(join(cwd, ENV_FILES[index] ?? ""), content);
			});
			const api = new FakeNeonApi({
				getNeonAuth: async () => ({ ...withoutUrl, jwksUrl }),
			});
			await pull(baseProps(api, cwd), { bundled: true });
			return ENV_FILES.map(
				(file) => readEnvFile(join(cwd, file)).NEON_AUTH_BASE_URL,
			);
		};

		const line = (url: string): string => `NEON_AUTH_BASE_URL=${url}\n`;
		const unrelatedUrl = "https://auth.example.com";

		it.each([
			["declares", "auth: true, ", liveUrl],
			["omits", "", undefined],
		])("writes the saved URL that matches the JWKS URL to the files that use it when neon.ts %s Auth", async (_, policy, third) => {
			const all = [liveUrl, liveUrl, third];
			for (const saved of [
				[line(otherUrl), line(liveUrl)],
				[line(liveUrl), line(otherUrl)],
				[line(""), line(liveUrl)],
			]) {
				expect(await urlsAfterPull(saved, policy)).toEqual(all);
			}
		});

		it("does not take a URL that is only a prefix of the JWKS URL for the match", async () => {
			const jwks = "https://auth.fake.neon.tech/neondb/auth/jwks.json";
			const prefix = "https://auth.fake.neon.tech/neondb";
			const match = `${prefix}/auth`;
			for (const saved of [
				[line(prefix), line(match)],
				[line(match), line(prefix)],
			]) {
				expect(
					await urlsAfterPull(saved, "auth: true, ", jwks),
				).toEqual([match, match, match]);
			}
		});

		it("drops a URL that belongs to another saved JWKS URL from every file", async () => {
			const jwks = `NEON_AUTH_JWKS_URL=${otherUrl}/.well-known/jwks.json\n`;
			expect(
				await urlsAfterPull([
					jwks + line(otherUrl),
					line(unrelatedUrl),
					line(otherUrl),
				]),
			).toEqual(["", unrelatedUrl, ""]);
		});

		it("keeps each file's own URL when none matches, and copies none", async () => {
			expect(
				await urlsAfterPull([
					`NEON_AUTH_JWKS_URL=${otherUrl}/keys\n${line(otherUrl)}`,
					line(unrelatedUrl),
					"",
				]),
			).toEqual([otherUrl, unrelatedUrl, undefined]);
		});
	});

	it.each([
		["with", `NEON_AUTH_JWKS_URL=${LIVE_AUTH.jwksUrl}\n`],
		["without", ""],
	])("keeps a saved Auth URL %s a JWKS URL on a pull of that variable alone when the API reports none", async (_, jwks) => {
		const { baseUrl, ...withoutUrl } = LIVE_AUTH;
		const file = join(cwd, "apps/web/.env.local");
		const saved = `NEON_BRANCH_ID=br-other\nNEON_AUTH_BASE_URL=${baseUrl}\n${jwks}`;
		writeFileSync(file, saved);

		await pull({
			...baseProps(
				new FakeNeonApi({ getNeonAuth: async () => withoutUrl }),
				cwd,
			),
			file: "apps/web/.env.local",
			envKeys: ["NEON_AUTH_BASE_URL"],
		});

		expect(readFileSync(file, "utf8")).toBe(saved);
	});

	it("reuses one branch credential across the files instead of minting per file", async () => {
		writePolicy(
			`buckets: { assets: {} }, envFiles: ${JSON.stringify(ENV_FILES)}`,
		);
		const api = new StorageNeonApi();

		await captureLog(async () => {
			await pull(baseProps(api, cwd));
		});
		writeFileSync(join(cwd, "apps/web/.env.local"), "APP_NAME=web\n");
		await captureLog(async () => {
			await pull(baseProps(api, cwd));
		});

		expect(api.createCalls).toBe(1);
		const keyIds = ENV_FILES.map(
			(file) => readEnvFile(join(cwd, file)).AWS_ACCESS_KEY_ID,
		);
		expect(keyIds).toEqual(Array(3).fill("cred-fake-0001"));
	});

	it.each([
		["first", 0],
		["second", 1],
	])("uses the only working key, which is in the %s file, instead of creating one", async (_, working) => {
		writePolicy(
			'buckets: { assets: {} }, envFiles: ["apps/web/.env.local", "apps/api/.env.local"]',
		);
		const files = ["apps/web/.env.local", "apps/api/.env.local"].map(
			(file) => join(cwd, file),
		);
		const api = new StorageNeonApi();
		await api.createCredential(PROJECT_ID, BRANCH_ID, {
			name: "app",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});
		files.forEach((file, index) => {
			const id = index === working ? "cred-fake-0001" : "cred-stale";
			writeFileSync(
				file,
				`AWS_ACCESS_KEY_ID=${id}\nAWS_SECRET_ACCESS_KEY=saved\nAWS_ENDPOINT_URL_S3=https://${BRANCH_ID}.storage.fake.neon.tech\n`,
			);
		});

		await pull(baseProps(api, cwd));

		expect(api.createCalls).toBe(1);
		for (const file of files) {
			expect(readEnvFile(file).AWS_ACCESS_KEY_ID).toBe("cred-fake-0001");
		}
	});

	it("never pairs one file's storage key id with another file's secret", async () => {
		writePolicy(
			'buckets: { assets: {} }, envFiles: ["apps/web/.env.local", "apps/api/.env.local"]',
		);
		const api = new StorageNeonApi();
		await captureLog(async () => {
			await pull(baseProps(api, cwd));
		});
		writeFileSync(
			join(cwd, "apps/web/.env.local"),
			"AWS_ACCESS_KEY_ID=cred-fake-0001\n",
		);
		writeFileSync(
			join(cwd, "apps/api/.env.local"),
			"AWS_ACCESS_KEY_ID=cred-previous\nAWS_SECRET_ACCESS_KEY=previous-value\n",
		);

		await captureLog(async () => {
			await pull(baseProps(api, cwd));
		});

		const web = readEnvFile(join(cwd, "apps/web/.env.local"));
		const live = api.credentials.find(
			(cred) => cred.tokenId === web.AWS_ACCESS_KEY_ID,
		);
		expect(live?.revokedAt).toBeUndefined();
		expect(web.AWS_SECRET_ACCESS_KEY).not.toBe("previous-value");
		expect(readEnvFile(join(cwd, "apps/api/.env.local"))).toMatchObject({
			AWS_ACCESS_KEY_ID: web.AWS_ACCESS_KEY_ID,
			AWS_SECRET_ACCESS_KEY: web.AWS_SECRET_ACCESS_KEY,
		});
	});

	it("removes another branch's storage credentials only from the file that holds them", async () => {
		writePolicy(
			'buckets: { assets: {} }, envFiles: ["apps/web/.env.local", "apps/api/.env.local"]',
		);
		writeFileSync(
			join(cwd, "apps/web/.env.local"),
			"AWS_ACCESS_KEY_ID=cred-br-parent\n" +
				"AWS_SECRET_ACCESS_KEY=value-br-parent\n" +
				"AWS_ENDPOINT_URL_S3=https://br-parent.storage.c-1.us-east-2.aws.neon.tech\n",
		);
		const ownKeys =
			"AWS_ACCESS_KEY_ID=own-key-id\n" +
			"AWS_SECRET_ACCESS_KEY=own-value\n" +
			"AWS_ENDPOINT_URL_S3=https://s3.us-east-1.amazonaws.com\n";
		writeFileSync(join(cwd, "apps/api/.env.local"), ownKeys);

		let result: Awaited<ReturnType<typeof pull>> = { status: "empty" };
		const logged = stripAnsi(
			await captureLog(async () => {
				result = await pull(baseProps(new FakeNeonApi(), cwd));
			}),
		);

		expect(result).toMatchObject({
			status: "written",
			files: [
				{
					file: join(cwd, "apps/web/.env.local"),
					removed: [],
					staleStorage: {
						branchId: "br-parent",
						removed: [
							"AWS_ACCESS_KEY_ID",
							"AWS_SECRET_ACCESS_KEY",
							"AWS_ENDPOINT_URL_S3",
						],
					},
				},
				expect.anything(),
			],
		});
		expect(result).toEqual(
			expect.objectContaining({
				files: [
					expect.anything(),
					{ file: join(cwd, "apps/api/.env.local"), removed: [] },
				],
			}),
		);
		const web = readEnvFile(join(cwd, "apps/web/.env.local"));
		expect(web.AWS_ACCESS_KEY_ID).toBeUndefined();
		expect(web.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(web.AWS_ENDPOINT_URL_S3).toBeUndefined();
		expect(readEnvFile(join(cwd, "apps/api/.env.local"))).toMatchObject({
			AWS_ACCESS_KEY_ID: "own-key-id",
			AWS_SECRET_ACCESS_KEY: "own-value",
			AWS_ENDPOINT_URL_S3: "https://s3.us-east-1.amazonaws.com",
		});
		const warnings = logged.match(/^WARNING: Removed .*$/gm) ?? [];
		expect(warnings).toEqual([
			"WARNING: Removed AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3 " +
				"from apps/web/.env.local: they are Object Storage credentials for branch br-parent, " +
				`and this pull wrote none for ${BRANCH_ID}.`,
		]);
	});

	it("is the pull bundled into link and checkout", async () => {
		const result = await autoPullEnvAfterPin({
			...baseProps(new FakeNeonApi(), cwd),
			envPull: true,
		});

		expect(result).toMatchObject({
			status: "written",
			files: ENV_FILES.map((file) => ({ file: join(cwd, file) })),
		});
		for (const file of ENV_FILES) {
			expect(readEnvFile(join(cwd, file)).DATABASE_URL).toBeDefined();
		}
	});

	describe("with a function of the branch", () => {
		const BY_PROTECTION =
			'envFiles: (branch) => branch.isProtected ? ["apps/web/.env.local"] : ["apps/web/.env.local", "packages/database/.env"]';
		/** Counts branch listings, so a test can tell whether the pull looked the branch up. */
		const listingClient = (branch: {
			name: string;
			default: boolean;
			protected: boolean;
		}) => {
			const client = {
				listings: 0,
				listProjectBranches: async () => {
					client.listings += 1;
					return {
						data: { branches: [{ id: BRANCH_ID, ...branch }] },
					};
				},
			};
			return client;
		};
		const protectedMain = {
			name: BRANCH_NAME,
			default: true,
			protected: true,
		};
		const preview = {
			name: "preview/pr-7",
			default: false,
			protected: false,
		};

		it("writes the files it returns for a protected branch", async () => {
			writePolicy(BY_PROTECTION);
			const client = listingClient(protectedMain);

			const logged = stripAnsi(
				await captureLog(async () => {
					await pull({
						...baseProps(new FakeNeonApi(), cwd),
						apiClient: client as never,
					});
				}),
			);

			expect(
				readEnvFile(join(cwd, "apps/web/.env.local")).DATABASE_URL,
			).toBeDefined();
			expect(existsSync(join(cwd, "packages/database/.env"))).toBe(false);
			expect(logged).toContain(
				"Pulled 5 Neon variables into apps/web/.env.local",
			);
			expect(client.listings).toBe(1);
		});

		it("writes the files it returns for an unprotected branch", async () => {
			writePolicy(BY_PROTECTION);
			const client = listingClient(preview);

			await captureLog(async () => {
				await pull({
					...baseProps(new FakeNeonApi(), cwd),
					apiClient: client as never,
					branch: preview.name,
				});
			});

			for (const file of [
				"apps/web/.env.local",
				"packages/database/.env",
			]) {
				expect(readEnvFile(join(cwd, file)).DATABASE_URL).toBeDefined();
			}
			expect(client.listings).toBe(1);
		});

		it("receives the branch the pull targets, frozen", async () => {
			writePolicy(
				'envFiles: (branch) => { if (!Object.isFrozen(branch)) throw new Error("not frozen"); return ["apps/web/.env." + [branch.name, branch.id, branch.exists, branch.isDefault, branch.isProtected].join("-")]; }',
			);

			await captureLog(async () => {
				await pull({
					...baseProps(new FakeNeonApi(), cwd),
					apiClient: listingClient(protectedMain) as never,
				});
			});

			expect(
				existsSync(
					join(
						cwd,
						`apps/web/.env.${BRANCH_NAME}-${BRANCH_ID}-true-true-true`,
					),
				),
			).toBe(true);
		});

		it("looks the branch up once when link or checkout pass only its id and name", async () => {
			writePolicy(BY_PROTECTION);
			const client = listingClient(preview);

			const result = await autoPullEnvAfterPin(
				{
					...baseProps(new FakeNeonApi(), cwd),
					apiClient: client as never,
					envPull: true,
				},
				{
					branchId: BRANCH_ID,
					branchName: preview.name,
					usedDefault: false,
				},
			);

			expect(result).toMatchObject({
				status: "written",
				files: [
					{ file: join(cwd, "apps/web/.env.local") },
					{ file: join(cwd, "packages/database/.env") },
				],
			});
			expect(client.listings).toBe(1);
		});

		it("does not look the branch up when the caller passes its listing facts", async () => {
			writePolicy(BY_PROTECTION);
			const client = listingClient(preview);

			await autoPullEnvAfterPin(
				{
					...baseProps(new FakeNeonApi(), cwd),
					apiClient: client as never,
					envPull: true,
				},
				{
					branchId: BRANCH_ID,
					branchName: preview.name,
					usedDefault: false,
					isDefault: false,
					isProtected: false,
				},
			);

			expect(
				readEnvFile(join(cwd, "packages/database/.env")).DATABASE_URL,
			).toBeDefined();
			expect(client.listings).toBe(0);
		});

		it("does not look the branch up for a static list", async () => {
			const client = listingClient(preview);

			await autoPullEnvAfterPin(
				{
					...baseProps(new FakeNeonApi(), cwd),
					apiClient: client as never,
					envPull: true,
				},
				{
					branchId: BRANCH_ID,
					branchName: preview.name,
					usedDefault: false,
				},
			);

			expect(client.listings).toBe(0);
		});

		it("names the branch when the function throws", async () => {
			writePolicy(
				'envFiles: (branch) => { throw new Error("no files for " + branch.name); }',
			);

			await expect(
				pull({
					...baseProps(new FakeNeonApi(), cwd),
					apiClient: listingClient(preview) as never,
					branch: preview.name,
				}),
			).rejects.toThrow(
				/envFiles threw while evaluating branch "preview\/pr-7"\.\n {2}- no files for preview\/pr-7/,
			);
		});

		it("is not called when --file names the target", async () => {
			writePolicy(
				'envFiles: () => { throw new Error("envFiles should not run"); }',
			);

			await captureLog(async () => {
				await pull({
					...baseProps(new FakeNeonApi(), cwd),
					file: ".env.only",
				});
			});

			expect(
				readEnvFile(join(cwd, ".env.only")).DATABASE_URL,
			).toBeDefined();
		});
	});

	it("leaves every file unwritten when the bundled pull hits a bad entry", async () => {
		writePolicy('envFiles: ["apps/web/.env.local", "apps/docs/.env"]');

		const result = await autoPullEnvAfterPin({
			...baseProps(new FakeNeonApi(), cwd),
			envPull: true,
		});

		expect(result.status).toBe("failed");
		expect(existsSync(join(cwd, "apps/web/.env.local"))).toBe(false);
	});

	it("gitignores each new file unless a .gitignore up to neon.ts already covers it", async () => {
		writeFileSync(join(cwd, ".gitignore"), ".env*.local\n");

		await captureLog(async () => {
			await pull(baseProps(new FakeNeonApi(), cwd));
		});

		expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(
			".env*.local\n",
		);
		expect(existsSync(join(cwd, "apps/web/.gitignore"))).toBe(false);
		expect(
			readFileSync(join(cwd, "packages/database/.gitignore"), "utf8"),
		).toBe(".env\n");
	});

	it.each([
		"/.env.local",
		".env.local/",
	])("does not count a root %s line as covering an app's file", async (line) => {
		writeFileSync(join(cwd, ".gitignore"), `${line}\n`);

		await captureLog(async () => {
			await pull(baseProps(new FakeNeonApi(), cwd));
		});

		expect(readFileSync(join(cwd, "apps/web/.gitignore"), "utf8")).toBe(
			".env.local\n",
		);
	});
});

/** A project created with a custom owner role, plus a second app role: no `neondb_owner`. */
class TwoRoleNeonApi extends FakeNeonApi {
	override async listBranchRoles(
		projectId: string,
		branchId: string,
	): Promise<NeonRoleSnapshot[]> {
		void projectId;
		return [
			{ name: "app_owner", branchId, protected: false },
			{ name: "app_reader", branchId, protected: false },
		];
	}
	override async listBranchDatabases(
		projectId: string,
		branchId: string,
	): Promise<NeonDatabaseSnapshot[]> {
		void projectId;
		return [{ name: "app", branchId, ownerName: "app_owner" }];
	}
}

describe("env pull --role-name", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-env-role-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	const runPull = (argv: string[], api: FakeNeonApi) =>
		builder(
			yargs()
				.exitProcess(false)
				.fail((message, error) => {
					throw error ?? new Error(message);
				}),
		).parseAsync(["pull", ...argv], baseProps(api, cwd));

	it("names the flag when the branch's role cannot be auto-picked", async () => {
		const error = await runPull([], new TwoRoleNeonApi()).then(
			() => undefined,
			(err: unknown) => err,
		);
		if (!(error instanceof Error)) {
			throw new Error("env pull picked a role on an ambiguous branch");
		}
		expect(error.message).toMatch(
			/has 2 roles and none is "neondb_owner".*`--role-name` to the Neon CLI's `neon env pull`/,
		);
		expect(matchErrorCode(error.message)).toBe("AMBIGUOUS_BRANCH_ROLE");
		expect(existsSync(join(cwd, ".env.local"))).toBe(false);
	});

	it("connects DATABASE_URL and DATABASE_URL_UNPOOLED as the named role", async () => {
		await runPull(["--role-name", "app_reader"], new TwoRoleNeonApi());

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(new URL(env.DATABASE_URL).username).toBe("app_reader");
		expect(new URL(env.DATABASE_URL_UNPOOLED).username).toBe("app_reader");
	});

	it("applies the named role when a neon.ts sets the policy", async () => {
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");

		await runPull(["--role-name", "app_owner"], new TwoRoleNeonApi());

		const env = readEnvFile(join(cwd, ".env.local"));
		expect(new URL(env.DATABASE_URL).username).toBe("app_owner");
	});

	it("lists the branch's roles when the named role does not exist", async () => {
		await expect(
			runPull(["--role-name", "app_writer"], new TwoRoleNeonApi()),
		).rejects.toThrow(
			/role "app_writer" not found.*Existing roles: app_owner, app_reader/,
		);
	});

	it("rejects an empty role name instead of auto-picking", async () => {
		await expect(
			runPull(["--role-name", ""], new TwoRoleNeonApi()),
		).rejects.toThrow("--role-name cannot be empty");
	});
});

describe("env pull option parsing", () => {
	it("rejects a misspelled selector before starting an unscoped pull", () => {
		const parser = builder(
			yargs(["pull", "--envs", "DATABASE_URL"])
				.exitProcess(false)
				.fail((message, error) => {
					throw error ?? new Error(message);
				}),
		);

		expect(() => parser.parse()).toThrow("Unknown argument: envs");
	});
});
