import { ErrorCode, PlatformError } from "@neon/config";
import type {
	AuthConfig,
	AuthMutation,
	ComputeSettings,
	ConfigureRealtimeInput,
	CreateBranchInput,
	CreateBucketInput,
	CreateCredentialInput,
	CreateProjectInput,
	CreateTriggerInput,
	DataApiSettings,
	DeployFunctionInput,
	EnableDataApiInput,
	GetConnectionUriInput,
	NeonApi,
	NeonAuthSettingsSnapshot,
	NeonAuthSnapshot,
	NeonBranchSnapshot,
	NeonBranchStorageSnapshot,
	NeonBucketSnapshot,
	NeonCredentialMeta,
	NeonCredentialReveal,
	NeonCredentialSecret,
	NeonCustomDomainSnapshot,
	NeonDataApiSnapshot,
	NeonDatabaseSnapshot,
	NeonEndpointSnapshot,
	NeonExtensionSnapshot,
	NeonFunctionDeploymentSnapshot,
	NeonFunctionSnapshot,
	NeonProjectSnapshot,
	NeonRealtimeSecret,
	NeonRealtimeSnapshot,
	NeonRoleSnapshot,
	NeonTriggerSnapshot,
	UpdateBranchInput,
	UpdateTriggerInput,
} from "@neon/config/v1";

/** Extensions the fake can install, with the versions production Neon reported. */
const FAKE_EXTENSION_VERSIONS: Record<string, string> = {
	lakebase_text: "0.1.3",
	lakebase_vector: "1.1.2",
	vector: "0.8.7",
};

/**
 * Test-only branch seed shape. Permits omitting `protected` (defaults to `false`) so the
 * many tests that pre-date the field don't have to spell it out on every entry.
 */
type SeedBranch = Omit<NeonBranchSnapshot, "protected"> & {
	protected?: boolean;
};

/**
 * In-memory NeonApi implementation used by tests. **Not** exported from `dist/`.
 *
 * Models the subset of Neon's data model that {@link Config} actually exercises:
 *
 * - Each project has a single read-write endpoint per branch (Neon's default), an `orgId`
 *   on the project, default endpoint settings, and a fixed region.
 * - Branches inherit endpoint defaults from the project when no explicit settings are set
 *   at create-time. This mirrors the real Neon API.
 *
 * The fake records a call log (`history`) so tests can assert on the exact sequence of API
 * operations that `pushConfig` performs.
 */
export class FakeNeonApi implements NeonApi {
	private nextId = 1;
	private readonly projects = new Map<string, NeonProjectSnapshot>();
	private readonly branches = new Map<string, NeonBranchSnapshot[]>();
	private readonly endpoints = new Map<string, NeonEndpointSnapshot[]>();
	private readonly roles = new Map<string, NeonRoleSnapshot[]>();
	private readonly databases = new Map<string, NeonDatabaseSnapshot[]>();
	/** Keyed by `${projectId}:${branchId}` so a project can have per-branch integrations. */
	private readonly neonAuth = new Map<string, NeonAuthSnapshot>();
	private readonly authSettings = new Map<string, NeonAuthSettingsSnapshot>();
	private readonly smtp = new Map<string, AuthConfig["emailProvider"]>();
	/** Keyed by `${projectId}:${branchId}:${databaseName}`. */
	private readonly neonDataApi = new Map<string, NeonDataApiSnapshot>();
	/** Branch-level Realtime state, keyed by `${projectId}:${branchId}`. */
	private readonly realtime = new Map<string, NeonRealtimeSnapshot>();
	/** Installed extension name → version, keyed by `${projectId}:${branchId}:${databaseName}`. */
	private readonly extensions = new Map<string, Map<string, string>>();
	/** Preview buckets, keyed by `${projectId}:${branchId}`. */
	private readonly buckets = new Map<string, NeonBucketSnapshot[]>();
	/** Object-storage connection overrides, keyed by `${projectId}:${branchId}`. */
	private readonly branchStorage = new Map<
		string,
		NeonBranchStorageSnapshot
	>();
	/** Branches where object storage is explicitly disabled (getProjectBranchStorage → null). */
	private readonly storageDisabled = new Set<string>();
	/** Preview functions, keyed by `${projectId}:${branchId}`. */
	private readonly functions = new Map<string, NeonFunctionSnapshot[]>();
	private readonly triggers = new Map<string, NeonTriggerSnapshot[]>();
	/** Custom domains keyed by normalized hostname (globally unique). */
	private readonly customDomains = new Map<
		string,
		{
			projectId: string;
			branchId: string;
			snapshot: NeonCustomDomainSnapshot;
		}
	>();
	/** Monotonic per-function deployment counter, keyed by `${projectId}:${branchId}:${slug}`. */
	private readonly functionDeployments = new Map<string, number>();
	private readonly functionSecrets = new WeakMap<
		NeonFunctionSnapshot,
		Set<string>
	>();
	private deploymentRecords = 0;
	/** Functions a branch lists only through its parent, keyed by `${projectId}:${branchId}:${slug}`. */
	private readonly inheritedFunctions = new Set<string>();
	/** Issued credentials (incl. secrets), keyed by `${projectId}:${branchId}`. */
	private readonly credentials = new Map<
		string,
		Array<
			NeonCredentialMeta & { apiToken: string; s3SecretAccessKey: string }
		>
	>();
	readonly history: Array<{ method: string; args: unknown[] }> = [];
	/** The provider a Neon-Auth Data API create picks; Neon reads it from a feature flag. */
	dataApiNeonAuthProvider = "better_auth";

	/**
	 * Seed the fake with a fully-formed project (and optionally extra branches), bypassing
	 * the public mutation API. Used by tests that want to assert on diff/update behaviour
	 * without first calling `createProject`.
	 *
	 * Each branch is seeded with a default `neondb_owner` role and `neondb` database unless
	 * overridden — matching what Neon's real `createProject` does. Pass `roles` / `databases`
	 * on a branch entry to model non-default setups (custom roles, multiple databases).
	 */
	seedProject(input: {
		project: NeonProjectSnapshot;
		branches?: Array<{
			branch: SeedBranch;
			endpoint?: Partial<NeonEndpointSnapshot>;
			roles?: Array<Partial<NeonRoleSnapshot> & { name: string }>;
			databases?: Array<Partial<NeonDatabaseSnapshot> & { name: string }>;
		}>;
	}): void {
		const project = { ...input.project };
		this.projects.set(project.id, project);
		const branches: NeonBranchSnapshot[] = [];
		const endpoints: NeonEndpointSnapshot[] = [];

		for (const entry of input.branches ?? []) {
			branches.push({ protected: false, ...entry.branch });
			endpoints.push(
				this.makeEndpoint(entry.branch.id, entry.endpoint, project),
			);
			this.seedBranchAuth(entry.branch.id, entry.roles, entry.databases);
		}

		if (branches.length === 0) {
			// Auto-create a default `production` branch so tests can rely on it existing.
			const defaultBranch: NeonBranchSnapshot = {
				id: this.allocateId("br"),
				name: "production",
				isDefault: true,
				protected: false,
			};
			branches.push(defaultBranch);
			endpoints.push(
				this.makeEndpoint(defaultBranch.id, undefined, project),
			);
			this.seedBranchAuth(defaultBranch.id);
		}

		this.branches.set(project.id, branches);
		this.endpoints.set(project.id, endpoints);
		for (const branch of branches) {
			this.seedDefaultBranchCredentials(project.id, branch.id);
		}
	}

	private seedBranchAuth(
		branchId: string,
		roles?: Array<Partial<NeonRoleSnapshot> & { name: string }>,
		databases?: Array<Partial<NeonDatabaseSnapshot> & { name: string }>,
	): void {
		const resolvedRoles: NeonRoleSnapshot[] = (
			roles ?? [{ name: "neondb_owner" }]
		).map((r) => ({
			name: r.name,
			branchId,
			protected: r.protected ?? false,
		}));
		this.roles.set(branchId, resolvedRoles);

		const resolvedDatabases: NeonDatabaseSnapshot[] = (
			databases ?? [{ name: "neondb" }]
		).map((d) => ({
			name: d.name,
			branchId,
			ownerName: d.ownerName ?? resolvedRoles[0]?.name ?? "neondb_owner",
		}));
		this.databases.set(branchId, resolvedDatabases);
	}

	private seedDefaultBranchCredentials(
		projectId: string,
		branchId: string,
	): void {
		const key = `${projectId}:${branchId}`;
		if ((this.credentials.get(key) ?? []).length > 0) return;
		this.issueCredential(projectId, branchId, {
			name: "Default object storage credential",
			scopes: ["storage:read", "storage:write"],
			principalType: "user",
		});
		this.issueCredential(projectId, branchId, {
			name: "Default AI gateway credential",
			scopes: ["ai_gateway:invoke"],
			principalType: "user",
		});
	}

	/** Test helper: drop every credential on a branch, including platform defaults. */
	clearBranchCredentials(projectId: string, branchId: string): void {
		this.credentials.set(`${projectId}:${branchId}`, []);
	}

	private issueCredential(
		projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): NeonCredentialSecret {
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const seq = this.nextId.toString(16).padStart(12, "0");
		this.nextId += 1;
		const tokenIdShort = `c${seq.slice(-11)}`;
		const tokenId = `${tokenIdShort}-fake-fake-fake-${seq}`;
		const apiToken = `nt_live_${tokenIdShort}_${seq}secret`;
		const s3SecretAccessKey = `s3secret${seq}`.padEnd(64, "0");
		const key = `${projectId}:${branchId}`;
		const list = this.credentials.get(key) ?? [];
		list.push({
			tokenId,
			tokenIdShort,
			...(input.name !== undefined ? { name: input.name } : {}),
			scopes: [...input.scopes],
			principalType: input.principalType,
			...(input.functionId !== undefined
				? { functionId: input.functionId }
				: {}),
			branchId,
			createdAt: "2026-01-01T00:00:00Z",
			apiToken,
			s3SecretAccessKey,
		});
		this.credentials.set(key, list);
		return {
			tokenId,
			tokenIdShort,
			...(input.name !== undefined ? { name: input.name } : {}),
			apiToken,
			s3SecretAccessKey,
			scopes: [...input.scopes],
			branchId,
			createdAt: "2026-01-01T00:00:00Z",
		};
	}

	async listProjects(filter: {
		orgId?: string;
	}): Promise<NeonProjectSnapshot[]> {
		this.history.push({ method: "listProjects", args: [filter] });
		const all = Array.from(this.projects.values());
		if (filter.orgId !== undefined) {
			return all.filter((p) => p.orgId === filter.orgId).map(clone);
		}
		return all.map(clone);
	}

	async getProject(projectId: string): Promise<NeonProjectSnapshot> {
		this.history.push({ method: "getProject", args: [projectId] });
		const found = this.projects.get(projectId);
		if (!found)
			throw new Error(`Fake Neon: project ${projectId} not found`);
		return clone(found);
	}

	async createProject(
		input: CreateProjectInput,
	): Promise<NeonProjectSnapshot> {
		this.history.push({ method: "createProject", args: [input] });
		const id = this.allocateId("proj");
		const project: NeonProjectSnapshot = {
			id,
			name: input.name,
			regionId: input.regionId,
			pgVersion: input.pgVersion ?? 17,
		};
		if (input.orgId) project.orgId = input.orgId;
		if (input.defaultEndpointSettings)
			project.defaultEndpointSettings = {
				...input.defaultEndpointSettings,
			};
		this.projects.set(id, project);

		const defaultBranch: NeonBranchSnapshot = {
			id: this.allocateId("br"),
			name: input.defaultBranchName ?? "main",
			isDefault: true,
			protected: false,
		};
		const defaultEndpoint = this.makeEndpoint(
			defaultBranch.id,
			undefined,
			project,
		);
		this.branches.set(id, [defaultBranch]);
		this.endpoints.set(id, [defaultEndpoint]);
		this.seedBranchAuth(defaultBranch.id);
		this.seedDefaultBranchCredentials(id, defaultBranch.id);

		return clone(project);
	}

	async updateProject(
		projectId: string,
		input: { name?: string; defaultEndpointSettings?: ComputeSettings },
	): Promise<NeonProjectSnapshot> {
		this.history.push({
			method: "updateProject",
			args: [projectId, input],
		});
		const existing = this.projects.get(projectId);
		if (!existing)
			throw new Error(`Fake Neon: project ${projectId} not found`);
		const updated: NeonProjectSnapshot = { ...existing };
		if (input.name !== undefined) updated.name = input.name;
		if (input.defaultEndpointSettings)
			updated.defaultEndpointSettings = {
				...input.defaultEndpointSettings,
			};
		this.projects.set(projectId, updated);
		return clone(updated);
	}

	async listBranches(projectId: string): Promise<NeonBranchSnapshot[]> {
		this.history.push({ method: "listBranches", args: [projectId] });
		return (this.branches.get(projectId) ?? []).map(clone);
	}

	async createBranch(
		projectId: string,
		input: CreateBranchInput,
	): Promise<{
		branch: NeonBranchSnapshot;
		endpoints: NeonEndpointSnapshot[];
	}> {
		this.history.push({ method: "createBranch", args: [projectId, input] });
		const project = this.projects.get(projectId);
		if (!project)
			throw new Error(`Fake Neon: project ${projectId} not found`);
		const branchList = this.branches.get(projectId) ?? [];

		if (branchList.some((b) => b.name === input.name)) {
			throw new Error(
				`Fake Neon: branch '${input.name}' already exists in project ${projectId}`,
			);
		}

		const branch: NeonBranchSnapshot = {
			id: this.allocateId("br"),
			name: input.name,
			isDefault: false,
			protected: input.protected === true,
		};
		if (input.parentId) branch.parentId = input.parentId;
		else if (branchList[0])
			branch.parentId =
				branchList.find((b) => b.isDefault)?.id ?? branchList[0].id;
		if (input.expiresAt) branch.expiresAt = input.expiresAt;

		branchList.push(branch);
		this.branches.set(projectId, branchList);

		const endpointSettings =
			input.computeSettings ?? project.defaultEndpointSettings;
		const endpoint = this.makeEndpoint(
			branch.id,
			endpointSettings,
			project,
		);
		const endpoints = this.endpoints.get(projectId) ?? [];
		endpoints.push(endpoint);
		this.endpoints.set(projectId, endpoints);

		// Inherit the roles/databases from the parent branch — Neon does the same
		// (every branch starts as a copy-on-write clone of its parent).
		const parentRoles =
			(branch.parentId ? this.roles.get(branch.parentId) : undefined) ??
			[];
		const parentDatabases =
			(branch.parentId
				? this.databases.get(branch.parentId)
				: undefined) ?? [];
		this.seedBranchAuth(
			branch.id,
			parentRoles.length > 0 ? parentRoles : undefined,
			parentDatabases.length > 0 ? parentDatabases : undefined,
		);
		const parentRealtime = branch.parentId
			? this.realtime.get(`${projectId}:${branch.parentId}`)
			: undefined;
		if (parentRealtime?.enabled) {
			this.realtime.set(`${projectId}:${branch.id}`, {
				enabled: true,
				pending: false,
				invocationUrl: `https://${branch.id}.fake.neon.tech/realtime`,
				...(parentRealtime.revision !== undefined
					? { revision: parentRealtime.revision }
					: {}),
				...(parentRealtime.allowedOrigins !== undefined
					? { allowedOrigins: [...parentRealtime.allowedOrigins] }
					: {}),
			});
		}
		if (branch.parentId) {
			const prefix = `${projectId}:${branch.parentId}:`;
			for (const [key, installed] of this.extensions) {
				if (!key.startsWith(prefix)) continue;
				this.extensions.set(
					`${projectId}:${branch.id}:${key.slice(prefix.length)}`,
					new Map(installed),
				);
			}
		}
		this.seedDefaultBranchCredentials(projectId, branch.id);

		return { branch: clone(branch), endpoints: [clone(endpoint)] };
	}

	async updateBranch(
		projectId: string,
		branchId: string,
		input: UpdateBranchInput,
	): Promise<NeonBranchSnapshot> {
		this.history.push({
			method: "updateBranch",
			args: [projectId, branchId, input],
		});
		const branchList = this.branches.get(projectId);
		if (!branchList)
			throw new Error(`Fake Neon: project ${projectId} not found`);
		const idx = branchList.findIndex((b) => b.id === branchId);
		if (idx === -1)
			throw new Error(`Fake Neon: branch ${branchId} not found`);
		const current = branchList[idx];
		const updated: NeonBranchSnapshot = { ...current };
		if (input.name !== undefined) updated.name = input.name;
		if (input.expiresAt === null) delete updated.expiresAt;
		else if (input.expiresAt !== undefined)
			updated.expiresAt = input.expiresAt;
		if (input.protected !== undefined) updated.protected = input.protected;
		branchList[idx] = updated;
		return clone(updated);
	}

	async listEndpoints(projectId: string): Promise<NeonEndpointSnapshot[]> {
		this.history.push({ method: "listEndpoints", args: [projectId] });
		return (this.endpoints.get(projectId) ?? []).map(clone);
	}

	async updateEndpoint(
		projectId: string,
		endpointId: string,
		settings: ComputeSettings,
	): Promise<NeonEndpointSnapshot> {
		this.history.push({
			method: "updateEndpoint",
			args: [projectId, endpointId, settings],
		});
		const endpoints = this.endpoints.get(projectId);
		if (!endpoints)
			throw new Error(`Fake Neon: project ${projectId} not found`);
		const idx = endpoints.findIndex((e) => e.id === endpointId);
		if (idx === -1)
			throw new Error(`Fake Neon: endpoint ${endpointId} not found`);
		const updated: NeonEndpointSnapshot = { ...endpoints[idx] };
		if (settings.autoscalingLimitMinCu !== undefined)
			updated.autoscalingLimitMinCu = settings.autoscalingLimitMinCu;
		if (settings.autoscalingLimitMaxCu !== undefined)
			updated.autoscalingLimitMaxCu = settings.autoscalingLimitMaxCu;
		if (settings.suspendTimeout !== undefined)
			updated.suspendTimeout = settings.suspendTimeout;
		endpoints[idx] = updated;
		return clone(updated);
	}

	async listBranchRoles(
		projectId: string,
		branchId: string,
	): Promise<NeonRoleSnapshot[]> {
		this.history.push({
			method: "listBranchRoles",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return (this.roles.get(branchId) ?? []).map(clone);
	}

	async listBranchDatabases(
		projectId: string,
		branchId: string,
	): Promise<NeonDatabaseSnapshot[]> {
		this.history.push({
			method: "listBranchDatabases",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return (this.databases.get(branchId) ?? []).map(clone);
	}

	async getConnectionUri(
		projectId: string,
		input: GetConnectionUriInput,
	): Promise<{ uri: string }> {
		this.history.push({
			method: "getConnectionUri",
			args: [projectId, input],
		});
		this.requireProject(projectId);

		const branchId = input.branchId ?? this.defaultBranchId(projectId);
		if (!branchId) {
			throw new Error(
				`Fake Neon: project ${projectId} has no default branch`,
			);
		}
		this.requireBranch(projectId, branchId);

		const roles = this.roles.get(branchId) ?? [];
		if (!roles.some((r) => r.name === input.roleName)) {
			throw new Error(
				`Fake Neon: role '${input.roleName}' not found on branch ${branchId}`,
			);
		}
		const databases = this.databases.get(branchId) ?? [];
		if (!databases.some((d) => d.name === input.databaseName)) {
			throw new Error(
				`Fake Neon: database '${input.databaseName}' not found on branch ${branchId}`,
			);
		}

		const project = this.projects.get(projectId);
		const region = project?.regionId ?? "aws-us-east-1";
		const hostPart = input.pooled
			? `${branchId}-pooler.${region}.fake.neon.tech`
			: `${branchId}.${region}.fake.neon.tech`;
		const uri = `postgresql://${input.roleName}:fake-password-for-${branchId}@${hostPart}/${input.databaseName}?sslmode=require`;
		return { uri };
	}

	async getNeonAuth(
		projectId: string,
		branchId: string,
	): Promise<NeonAuthSnapshot | null> {
		this.history.push({
			method: "getNeonAuth",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const found = this.neonAuth.get(`${projectId}:${branchId}`);
		return found ? clone(publicNeonAuthSnapshot(found)) : null;
	}

	async enableNeonAuth(
		projectId: string,
		branchId: string,
		input: { databaseName?: string; requireCreate?: boolean } = {},
	): Promise<NeonAuthSnapshot> {
		this.history.push({
			method: "enableNeonAuth",
			args: [projectId, branchId, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		const existing = this.neonAuth.get(key);
		if (existing && input.requireCreate)
			throw new PlatformError(
				ErrorCode.Conflict,
				"Neon Auth is already enabled.",
			);
		if (existing) return clone(publicNeonAuthSnapshot(existing));
		const snapshot: NeonAuthSnapshot = {
			projectId: `auth-${branchId}`,
			publishableClientKey: `pub-${branchId}`,
			secretServerKey: `secret-${branchId}`,
			jwksUrl: `https://api.fake.neon.tech/auth/${projectId}/${branchId}/.well-known/jwks.json`,
			baseUrl: `https://api.fake.neon.tech/auth/${projectId}/${branchId}`,
			authProvider: "better_auth",
		};
		this.neonAuth.set(key, snapshot);
		return clone(snapshot);
	}

	private settingsFor(key: string): NeonAuthSettingsSnapshot {
		if (!this.neonAuth.has(key))
			throw new PlatformError(
				ErrorCode.NotFound,
				"Neon Auth is not enabled.",
			);
		return (
			this.authSettings.get(key) ?? {
				allowLocalhost: true,
				logsExport: true,
				emailProvider: { type: "shared" },
				socialProviders: [{ id: "google", type: "shared" }],
				webhooks: { enabled: false },
				trustedOrigins: [],
			}
		);
	}

	async getNeonAuthSettings(
		projectId: string,
		branchId: string,
		desired?: AuthConfig,
	): Promise<NeonAuthSettingsSnapshot> {
		this.history.push({
			method: "getNeonAuthSettings",
			args: [projectId, branchId],
		});
		const key = `${projectId}:${branchId}`;
		const settings = clone(this.settingsFor(key));
		if (!desired) return settings;
		if (desired.appName === undefined) delete settings.appName;
		if (desired.trustedOrigins === undefined)
			delete settings.trustedOrigins;
		if (desired.webhooks === undefined) delete settings.webhooks;
		const server = this.smtp.get(key);
		const wanted = desired.emailProvider;
		if (typeof server === "object" && typeof wanted === "object") {
			settings.smtpDrift = (
				["host", "username", "password"] as const
			).filter((field) => server[field] !== wanted[field]);
		}
		return settings;
	}

	async updateNeonAuthSettings(
		projectId: string,
		branchId: string,
		mutation: AuthMutation,
		desired: AuthConfig,
	): Promise<void> {
		const key = `${projectId}:${branchId}`;
		const state = this.settingsFor(key);
		this.history.push({
			method: "updateNeonAuthSettings",
			args: [projectId, branchId, clone(mutation)],
		});
		switch (mutation.resource) {
			case "appName":
				state.appName = mutation.appName;
				break;
			case "allowLocalhost":
			case "logsExport":
				state[mutation.resource] = mutation.enabled;
				break;
			case "emailAndPassword": {
				const { emailAndPassword, emailVerification, emailOTP } =
					mutation.body;
				if (emailAndPassword)
					state.emailAndPassword = {
						...state.emailAndPassword,
						...emailAndPassword,
					};
				if (emailVerification)
					state.emailVerification = {
						...state.emailVerification,
						...emailVerification,
					};
				if (emailOTP) state.emailOTP = emailOTP;
				break;
			}
			case "magicLink":
				state.magicLink = { ...state.magicLink, ...mutation.body };
				break;
			case "phoneNumber":
				state.phoneNumber = {
					...state.phoneNumber,
					...mutation.body,
				};
				break;
			case "organization":
				state.organization = {
					...state.organization,
					...mutation.body,
				};
				break;
			case "oauthProvider":
				state.oauthProvider = {
					enabled: false,
					...state.oauthProvider,
					...mutation.body,
				};
				break;
			case "webhooks":
				state.webhooks = {
					...mutation.body,
					url: desired.webhooks
						? desired.webhooks.url
						: state.webhooks?.url,
				};
				break;
			case "emailProvider":
				state.emailProvider =
					mutation.body.type === "shared"
						? mutation.body
						: {
								...state.emailProvider,
								...mutation.body,
							};
				this.smtp.set(key, desired.emailProvider);
				break;
			case "trustedOrigins": {
				const origins = new Set(state.trustedOrigins);
				if (mutation.action === "add") origins.add(mutation.origin);
				else origins.delete(mutation.origin);
				state.trustedOrigins = [...origins];
				break;
			}
			case "socialProviders": {
				const existing = state.socialProviders?.find(
					(entry) => entry.id === mutation.id,
				);
				state.socialProviders =
					state.socialProviders?.filter(
						(entry) => entry.id !== mutation.id,
					) ?? [];
				if (mutation.action !== "remove")
					state.socialProviders.push({
						...existing,
						id: mutation.id,
						type: mutation.body ? "standard" : "shared",
						...mutation.body,
					});
				break;
			}
		}
		this.authSettings.set(key, state);
	}

	async getNeonDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<NeonDataApiSnapshot | null> {
		this.history.push({
			method: "getNeonDataApi",
			args: [projectId, branchId, databaseName],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const found = this.neonDataApi.get(
			`${projectId}:${branchId}:${databaseName}`,
		);
		return found ? clone(found) : null;
	}

	async enableProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		input?: EnableDataApiInput,
	): Promise<NeonDataApiSnapshot> {
		this.history.push({
			method: "enableProjectBranchDataApi",
			args: [projectId, branchId, databaseName, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}:${databaseName}`;
		const existing = this.neonDataApi.get(key);
		if (existing && input?.requireCreate)
			throw new PlatformError(
				ErrorCode.Conflict,
				"Data API already enabled.",
			);
		if (existing) return clone(existing);
		const snapshot: NeonDataApiSnapshot = {
			url: `https://${branchId}.fake.neon.tech/data-api/${databaseName}`,
			status: "ready",
			// The real API records the create-time provider; an omitted one is "none".
			authProvider:
				input?.authProvider === "external"
					? "external"
					: input?.authProvider === "neon"
						? "neon_auth"
						: "none",
		};
		if (input?.authProvider === "external") {
			if (input.jwksUrl !== undefined) snapshot.jwksUrl = input.jwksUrl;
			if (input.providerName !== undefined)
				snapshot.providerName = input.providerName;
			if (input.jwtAudience !== undefined)
				snapshot.jwtAudience = input.jwtAudience;
		}
		if (input?.settings) snapshot.settings = { ...input.settings };
		// Neon provisions Neon Auth on the branch when the project has none on any branch.
		const projectHasAuth = [...this.neonAuth.keys()].some((authKey) =>
			authKey.startsWith(`${projectId}:`),
		);
		if (input?.authProvider === "neon" && !projectHasAuth) {
			this.neonAuth.set(`${projectId}:${branchId}`, {
				projectId: `auth-${branchId}`,
				jwksUrl: `https://api.fake.neon.tech/auth/${projectId}/${branchId}/.well-known/jwks.json`,
				baseUrl: `https://api.fake.neon.tech/auth/${projectId}/${branchId}`,
				authProvider: this.dataApiNeonAuthProvider,
			});
		}
		this.neonDataApi.set(key, snapshot);
		return clone(snapshot);
	}

	async updateProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		settings: DataApiSettings,
	): Promise<NeonDataApiSnapshot> {
		this.history.push({
			method: "updateProjectBranchDataApi",
			args: [projectId, branchId, databaseName, settings],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}:${databaseName}`;
		const existing = this.neonDataApi.get(key);
		if (!existing) {
			throw new Error(
				`Fake Neon: Data API not enabled on ${branchId}/${databaseName}`,
			);
		}
		const updated: NeonDataApiSnapshot = {
			...existing,
			settings: clone(settings),
		};
		this.neonDataApi.set(key, updated);
		return clone(updated);
	}

	async deleteProjectBranchDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
	): Promise<void> {
		this.history.push({
			method: "deleteProjectBranchDataApi",
			args: [projectId, branchId, databaseName],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		this.neonDataApi.delete(`${projectId}:${branchId}:${databaseName}`);
	}

	async getProjectBranchRealtime(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSnapshot> {
		this.history.push({
			method: "getProjectBranchRealtime",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return clone(
			this.realtime.get(`${projectId}:${branchId}`) ?? {
				enabled: false,
				pending: false,
			},
		);
	}

	async getProjectBranchRealtimeSecret(
		projectId: string,
		branchId: string,
	): Promise<NeonRealtimeSecret> {
		this.history.push({
			method: "getProjectBranchRealtimeSecret",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const state = this.realtime.get(`${projectId}:${branchId}`);
		if (!state?.enabled) {
			throw new Error(
				`Fake Neon: Realtime is not enabled on ${branchId}`,
			);
		}
		return {
			secret: `nrt_live_1_${branchId}`,
			pending: state.pending,
		};
	}

	async enableProjectBranchRealtime(
		projectId: string,
		branchId: string,
		input?: ConfigureRealtimeInput,
	): Promise<void> {
		this.history.push({
			method: "enableProjectBranchRealtime",
			args: [projectId, branchId, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		const current = this.realtime.get(key);
		this.realtime.set(key, {
			enabled: true,
			pending: false,
			invocationUrl: `https://${branchId}.fake.neon.tech/realtime`,
			revision: (current?.revision ?? 0) + 1,
			...(input?.allowedOrigins !== undefined
				? { allowedOrigins: [...input.allowedOrigins] }
				: current?.allowedOrigins !== undefined
					? { allowedOrigins: [...current.allowedOrigins] }
					: {}),
		});
	}

	async disableProjectBranchRealtime(
		projectId: string,
		branchId: string,
	): Promise<void> {
		this.history.push({
			method: "disableProjectBranchRealtime",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		this.realtime.delete(`${projectId}:${branchId}`);
	}

	async listDatabaseExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<NeonExtensionSnapshot[]> {
		this.history.push({
			method: "listDatabaseExtensions",
			args: [projectId, branchId, databaseName, [...names]],
		});
		this.requireDatabase(projectId, branchId, databaseName);
		const installed = this.extensions.get(
			`${projectId}:${branchId}:${databaseName}`,
		);
		return names
			.filter((name) => this.extensionAvailable(projectId, name))
			.sort()
			.map((name) => {
				const version = installed?.get(name);
				return version === undefined
					? { name }
					: { name, installedVersion: version };
			});
	}

	async createDatabaseExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<void> {
		this.history.push({
			method: "createDatabaseExtensions",
			args: [projectId, branchId, databaseName, [...names]],
		});
		this.requireDatabase(projectId, branchId, databaseName);
		const key = `${projectId}:${branchId}:${databaseName}`;
		const installed = new Map(this.extensions.get(key));
		for (const name of names) {
			const version = FAKE_EXTENSION_VERSIONS[name];
			if (
				version === undefined ||
				!this.extensionAvailable(projectId, name)
			) {
				throw new Error(
					`Fake Neon: extension "${name}" is not in the allowed extensions list`,
				);
			}
			if (name === "lakebase_vector" && !installed.has("vector")) {
				installed.set("vector", FAKE_EXTENSION_VERSIONS.vector);
			}
			if (!installed.has(name)) installed.set(name, version);
		}
		this.extensions.set(key, installed);
	}

	async dropDatabaseExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		names: readonly string[],
	): Promise<void> {
		this.history.push({
			method: "dropDatabaseExtensions",
			args: [projectId, branchId, databaseName, [...names]],
		});
		this.requireDatabase(projectId, branchId, databaseName);
		const installed = this.extensions.get(
			`${projectId}:${branchId}:${databaseName}`,
		);
		for (const name of names) installed?.delete(name);
	}

	/** Lakebase extensions ship with Postgres 16 and later, as on Neon. */
	private extensionAvailable(projectId: string, name: string): boolean {
		if (FAKE_EXTENSION_VERSIONS[name] === undefined) return false;
		const pgVersion = this.projects.get(projectId)?.pgVersion ?? 0;
		return !name.startsWith("lakebase_") || pgVersion >= 16;
	}

	/** Test helper: mark extensions installed in a branch database. */
	seedExtensions(
		projectId: string,
		branchId: string,
		databaseName: string,
		installed: Record<string, string>,
	): void {
		this.extensions.set(
			`${projectId}:${branchId}:${databaseName}`,
			new Map(Object.entries(installed)),
		);
	}

	/** Test helper: attach a Neon Auth integration to a branch. */
	seedNeonAuth(
		projectId: string,
		branchId: string,
		snapshot: NeonAuthSnapshot,
	): void {
		this.neonAuth.set(`${projectId}:${branchId}`, { ...snapshot });
	}

	/** Test helper: attach a Neon Data API integration to a branch + database. */
	seedNeonDataApi(
		projectId: string,
		branchId: string,
		databaseName: string,
		snapshot: NeonDataApiSnapshot,
	): void {
		this.neonDataApi.set(`${projectId}:${branchId}:${databaseName}`, {
			...snapshot,
		});
	}

	/** Test helper: set a branch's Realtime state. */
	seedRealtime(
		projectId: string,
		branchId: string,
		snapshot: NeonRealtimeSnapshot,
	): void {
		this.realtime.set(`${projectId}:${branchId}`, clone(snapshot));
	}

	// ─── Preview: buckets ──────────────────────────────────────────────────────

	async listBranchBuckets(
		projectId: string,
		branchId: string,
	): Promise<NeonBucketSnapshot[]> {
		this.history.push({
			method: "listBranchBuckets",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return (this.buckets.get(`${projectId}:${branchId}`) ?? []).map(clone);
	}

	async createBranchBucket(
		projectId: string,
		branchId: string,
		input: CreateBucketInput,
	): Promise<NeonBucketSnapshot> {
		this.history.push({
			method: "createBranchBucket",
			args: [projectId, branchId, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		const list = this.buckets.get(key) ?? [];
		if (list.some((b) => b.name === input.name)) {
			throw new Error(
				`Fake Neon: bucket '${input.name}' already exists on branch ${branchId}`,
			);
		}
		const snapshot: NeonBucketSnapshot = {
			name: input.name,
			accessLevel: input.accessLevel ?? "private",
		};
		list.push(snapshot);
		this.buckets.set(key, list);
		return clone(snapshot);
	}

	async deleteBranchBucket(
		projectId: string,
		branchId: string,
		bucketName: string,
	): Promise<void> {
		this.history.push({
			method: "deleteBranchBucket",
			args: [projectId, branchId, bucketName],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		const list = this.buckets.get(key) ?? [];
		this.buckets.set(
			key,
			list.filter((b) => b.name !== bucketName),
		);
	}

	async getProjectBranchStorage(
		projectId: string,
		branchId: string,
	): Promise<NeonBranchStorageSnapshot | null> {
		this.history.push({
			method: "getProjectBranchStorage",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		if (this.storageDisabled.has(key)) return null;
		const override = this.branchStorage.get(key);
		if (override) return clone(override);
		const region = (
			this.projects.get(projectId)?.regionId ?? "aws-us-east-1"
		).replace(/^[a-z]+-/, "");
		return {
			s3Endpoint: `https://${branchId}.storage.fake.neon.tech`,
			region,
			forcePathStyle: true,
		};
	}

	// ─── Preview: functions ────────────────────────────────────────────────────

	async listBranchFunctions(
		projectId: string,
		branchId: string,
	): Promise<NeonFunctionSnapshot[]> {
		this.history.push({
			method: "listBranchFunctions",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return (this.functions.get(`${projectId}:${branchId}`) ?? []).map(
			clone,
		);
	}

	async deleteBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
	): Promise<void> {
		this.history.push({
			method: "deleteBranchFunction",
			args: [projectId, branchId, slug],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		const list = this.functions.get(key) ?? [];
		this.functions.set(
			key,
			list.filter((f) => f.slug !== slug),
		);
		// A recreated slug is a new function: its first deployment is version 1 again.
		this.functionDeployments.delete(`${projectId}:${branchId}:${slug}`);
	}

	async deployBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
		input: DeployFunctionInput,
	): Promise<NeonFunctionDeploymentSnapshot> {
		this.history.push({
			method: "deployBranchFunction",
			args: [projectId, branchId, slug, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		const list = this.functions.get(key) ?? [];
		let fn = list.find((f) => f.slug === slug);
		if (!fn) {
			// Neon creates the function on its first deployment — there is no separate
			// create endpoint — so the fake mirrors that by materializing the function
			// here instead of throwing. The deploy carries no name, so it defaults to slug.
			fn = {
				// Neon returns the slug as the ID, so a recreated function has the same ID.
				id: slug,
				slug,
				name: slug,
				invocationUrl: `https://${branchId}.fake.neon.tech/functions/${slug}`,
			};
			list.push(fn);
			this.functions.set(key, list);
		}
		const secrets = this.functionSecrets.get(fn) ?? new Set<string>();
		for (const name of Object.keys(input.config ?? {})) {
			if (secrets.has(name)) {
				throw new PlatformError(
					ErrorCode.Conflict,
					`Secret ${name} cannot be reclassified as config`,
					{
						details: {
							status: 409,
							neonCode: "secret_reclassified",
						},
					},
				);
			}
		}
		for (const [name, value] of Object.entries(input.environment)) {
			if (value === "") secrets.delete(name);
			else secrets.add(name);
		}
		this.functionSecrets.set(fn, secrets);
		const deployKey = `${projectId}:${branchId}:${slug}`;
		if (this.inheritedFunctions.delete(deployKey)) {
			// Neon's first deployment of an inherited function creates the branch's own
			// copy, named after its slug.
			fn.name = slug;
		}
		const id = (this.functionDeployments.get(deployKey) ?? 0) + 1;
		this.functionDeployments.set(deployKey, id);
		this.deploymentRecords += 1;
		const createdAt = new Date(
			Date.UTC(2026, 0, 1) + this.deploymentRecords * 1000,
		).toISOString();
		fn.activeDeploymentId = id;
		fn.currentDeployment = { id, status: "completed", createdAt };
		return { id, status: "completed", createdAt };
	}

	async getBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
	): Promise<NeonFunctionSnapshot> {
		this.history.push({
			method: "getBranchFunction",
			args: [projectId, branchId, slug],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const fn = (this.functions.get(`${projectId}:${branchId}`) ?? []).find(
			(item) => item.slug === slug,
		);
		if (!fn) {
			throw new PlatformError(
				ErrorCode.NotFound,
				`Function ${JSON.stringify(slug)} was not found.`,
				{ details: { status: 404 } },
			);
		}
		return clone(fn);
	}

	async updateBranchFunction(
		projectId: string,
		branchId: string,
		slug: string,
		input: { name: string },
	): Promise<NeonFunctionSnapshot> {
		this.history.push({
			method: "updateBranchFunction",
			args: [projectId, branchId, slug, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const fn = (this.functions.get(`${projectId}:${branchId}`) ?? []).find(
			(item) => item.slug === slug,
		);
		if (
			!fn ||
			this.inheritedFunctions.has(`${projectId}:${branchId}:${slug}`)
		) {
			throw new PlatformError(
				ErrorCode.NotFound,
				`Function ${JSON.stringify(slug)} was not found.`,
				{ details: { status: 404 } },
			);
		}
		fn.name = input.name.trim();
		return clone(fn);
	}

	async listBranchTriggers(
		projectId: string,
		branchId: string,
	): Promise<NeonTriggerSnapshot[]> {
		this.history.push({
			method: "listBranchTriggers",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return (this.triggers.get(`${projectId}:${branchId}`) ?? []).map(clone);
	}

	async createBranchTrigger(
		projectId: string,
		branchId: string,
		input: CreateTriggerInput,
	): Promise<NeonTriggerSnapshot> {
		this.history.push({
			method: "createBranchTrigger",
			args: [projectId, branchId, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const snapshot = snapshotFromCreateTrigger(
			this.allocateId("trg"),
			input,
		);
		const key = `${projectId}:${branchId}`;
		const list = this.triggers.get(key) ?? [];
		list.push(snapshot);
		this.triggers.set(key, list);
		return clone(snapshot);
	}

	async updateBranchTrigger(
		projectId: string,
		branchId: string,
		triggerId: string,
		input: UpdateTriggerInput,
	): Promise<NeonTriggerSnapshot> {
		this.history.push({
			method: "updateBranchTrigger",
			args: [projectId, branchId, triggerId, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const list = this.triggers.get(`${projectId}:${branchId}`) ?? [];
		const found = list.find((t) => t.triggerId === triggerId);
		if (!found) {
			throw new Error(
				`Fake Neon: trigger ${triggerId} not found on branch ${branchId}`,
			);
		}
		applyTriggerPatch(found, input);
		return clone(found);
	}

	async deleteBranchTrigger(
		projectId: string,
		branchId: string,
		triggerId: string,
	): Promise<void> {
		this.history.push({
			method: "deleteBranchTrigger",
			args: [projectId, branchId, triggerId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const key = `${projectId}:${branchId}`;
		this.triggers.set(
			key,
			(this.triggers.get(key) ?? []).filter(
				(t) => t.triggerId !== triggerId,
			),
		);
	}

	seedTrigger(
		projectId: string,
		branchId: string,
		snapshot: NeonTriggerSnapshot,
	): void {
		const key = `${projectId}:${branchId}`;
		const list = this.triggers.get(key) ?? [];
		list.push({ ...snapshot });
		this.triggers.set(key, list);
	}

	async listBranchCustomDomains(
		projectId: string,
		branchId: string,
	): Promise<NeonCustomDomainSnapshot[]> {
		this.history.push({
			method: "listBranchCustomDomains",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		return [...this.customDomains.values()]
			.filter((e) => e.projectId === projectId && e.branchId === branchId)
			.map((e) => clone(e.snapshot));
	}

	async registerBranchCustomDomain(
		projectId: string,
		branchId: string,
		input: { domain: string; functionSlug: string },
	): Promise<NeonCustomDomainSnapshot> {
		this.history.push({
			method: "registerBranchCustomDomain",
			args: [projectId, branchId, input],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const functions = this.functions.get(`${projectId}:${branchId}`) ?? [];
		if (!functions.some((fn) => fn.slug === input.functionSlug)) {
			throw new PlatformError(
				ErrorCode.NotFound,
				`function ${JSON.stringify(input.functionSlug)} not found on branch ${branchId}`,
				{ details: { status: 404 } },
			);
		}
		const existing = this.customDomains.get(input.domain);
		if (existing) {
			if (
				existing.projectId === projectId &&
				existing.branchId === branchId &&
				existing.snapshot.entityType === "function" &&
				existing.snapshot.entityId === input.functionSlug
			) {
				return clone(existing.snapshot);
			}
			throw new PlatformError(
				ErrorCode.Conflict,
				`a conflicting resource already exists on Neon.`,
				{
					details: {
						status: 409,
						neonMessage: "domain already registered",
					},
				},
			);
		}
		const snapshot: NeonCustomDomainSnapshot = {
			domain: input.domain,
			entityType: "function",
			entityId: input.functionSlug,
			cnameTarget: "custom-domains.fake.neon.tech",
		};
		this.customDomains.set(input.domain, {
			projectId,
			branchId,
			snapshot,
		});
		return clone(snapshot);
	}

	async deleteBranchCustomDomain(
		projectId: string,
		branchId: string,
		domain: string,
	): Promise<void> {
		this.history.push({
			method: "deleteBranchCustomDomain",
			args: [projectId, branchId, domain],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const existing = this.customDomains.get(domain);
		if (
			!existing ||
			existing.projectId !== projectId ||
			existing.branchId !== branchId
		) {
			throw new PlatformError(
				ErrorCode.NotFound,
				`custom domain ${JSON.stringify(domain)} not found on branch ${branchId}`,
				{ details: { status: 404 } },
			);
		}
		this.customDomains.delete(domain);
	}

	/** Test helper: attach a custom domain to a branch. */
	seedCustomDomain(
		projectId: string,
		branchId: string,
		snapshot: NeonCustomDomainSnapshot,
	): void {
		this.customDomains.set(snapshot.domain, {
			projectId,
			branchId,
			snapshot: { ...snapshot },
		});
	}

	// ─── Preview: AI Gateway ───────────────────────────────────────────────────
	//
	// No methods: the AI Gateway is always available on a branch (credential-gated, not
	// per-branch provisioned), so the real adapter exposes no enable/disable/status route and
	// neither does this fake. `preview.aiGateway` only drives the branch credential's
	// `ai_gateway:invoke` scope (see `createCredential`).

	// ─── Preview: branch-scoped credentials ──────────────────────────────────

	async createCredential(
		projectId: string,
		branchId: string,
		input: CreateCredentialInput,
	): Promise<NeonCredentialSecret> {
		this.history.push({
			method: "createCredential",
			args: [projectId, branchId, input],
		});
		return clone(this.issueCredential(projectId, branchId, input));
	}

	async listCredentials(
		projectId: string,
		branchId: string,
	): Promise<NeonCredentialMeta[]> {
		this.history.push({
			method: "listCredentials",
			args: [projectId, branchId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const list = this.credentials.get(`${projectId}:${branchId}`) ?? [];
		return list
			.filter((c) => c.revokedAt === undefined)
			.map(({ apiToken: _a, s3SecretAccessKey: _s, ...meta }) =>
				clone(meta),
			);
	}

	async revealCredential(
		projectId: string,
		branchId: string,
		tokenId: string,
	): Promise<NeonCredentialReveal> {
		this.history.push({
			method: "revealCredential",
			args: [projectId, branchId, tokenId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const found = (
			this.credentials.get(`${projectId}:${branchId}`) ?? []
		).find((c) => c.tokenId === tokenId && c.revokedAt === undefined);
		if (!found) {
			throw new Error(
				`Fake Neon: credential ${tokenId} not found on branch ${branchId}`,
			);
		}
		return {
			tokenId: found.tokenId,
			apiToken: found.apiToken,
			s3SecretAccessKey: found.s3SecretAccessKey,
		};
	}

	async revokeCredential(
		projectId: string,
		branchId: string,
		tokenId: string,
	): Promise<void> {
		this.history.push({
			method: "revokeCredential",
			args: [projectId, branchId, tokenId],
		});
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		const list = this.credentials.get(`${projectId}:${branchId}`) ?? [];
		for (const cred of list) {
			if (cred.tokenId === tokenId && cred.revokedAt === undefined) {
				cred.revokedAt = "2026-01-02T00:00:00Z";
			}
		}
	}

	/** Test helper: attach a bucket to a branch. */
	seedBucket(
		projectId: string,
		branchId: string,
		snapshot: NeonBucketSnapshot,
	): void {
		const key = `${projectId}:${branchId}`;
		const list = this.buckets.get(key) ?? [];
		list.push({ ...snapshot });
		this.buckets.set(key, list);
	}

	/** Test helper: override a branch's object-storage connection details. */
	seedBranchStorage(
		projectId: string,
		branchId: string,
		snapshot: NeonBranchStorageSnapshot,
	): void {
		this.storageDisabled.delete(`${projectId}:${branchId}`);
		this.branchStorage.set(`${projectId}:${branchId}`, { ...snapshot });
	}

	/** Test helper: mark object storage as not enabled on a branch. */
	seedStorageDisabled(projectId: string, branchId: string): void {
		this.storageDisabled.add(`${projectId}:${branchId}`);
	}

	/** Test helper: attach a function to a branch, optionally as inherited from its parent. */
	seedFunction(
		projectId: string,
		branchId: string,
		snapshot: NeonFunctionSnapshot,
		options: { inherited?: boolean } = {},
	): void {
		const key = `${projectId}:${branchId}`;
		const list = this.functions.get(key) ?? [];
		list.push({ ...snapshot });
		this.functions.set(key, list);
		if (options.inherited) {
			this.inheritedFunctions.add(`${key}:${snapshot.slug}`);
		}
		const lastId =
			snapshot.currentDeployment?.id ?? snapshot.activeDeploymentId;
		if (lastId !== undefined) {
			this.functionDeployments.set(
				`${projectId}:${branchId}:${snapshot.slug}`,
				lastId,
			);
		}
	}

	private requireProject(projectId: string): void {
		if (!this.projects.has(projectId))
			throw new Error(`Fake Neon: project ${projectId} not found`);
	}

	private requireDatabase(
		projectId: string,
		branchId: string,
		databaseName: string,
	): void {
		this.requireProject(projectId);
		this.requireBranch(projectId, branchId);
		if (
			!(this.databases.get(branchId) ?? []).some(
				(d) => d.name === databaseName,
			)
		) {
			throw new Error(
				`Fake Neon: database ${databaseName} not found on branch ${branchId}`,
			);
		}
	}

	private requireBranch(projectId: string, branchId: string): void {
		const branchList = this.branches.get(projectId) ?? [];
		if (!branchList.some((b) => b.id === branchId)) {
			throw new Error(
				`Fake Neon: branch ${branchId} not found in project ${projectId}`,
			);
		}
	}

	private defaultBranchId(projectId: string): string | undefined {
		const branchList = this.branches.get(projectId) ?? [];
		return (branchList.find((b) => b.isDefault) ?? branchList[0])?.id;
	}

	private allocateId(prefix: string): string {
		const id = `${prefix}-fake-${this.nextId.toString(36)}`;
		this.nextId += 1;
		return id;
	}

	private makeEndpoint(
		branchId: string,
		override: Partial<NeonEndpointSnapshot> | undefined,
		project: NeonProjectSnapshot,
	): NeonEndpointSnapshot {
		const projectDefaults = project.defaultEndpointSettings;
		const id = override?.id ?? this.allocateId("ep");
		return {
			id,
			host:
				override?.host ??
				`${id}.${project.regionId ?? "aws-us-east-1"}.fake.neon.tech`,
			branchId,
			type: override?.type ?? "read_write",
			autoscalingLimitMinCu:
				override?.autoscalingLimitMinCu ??
				projectDefaults?.autoscalingLimitMinCu ??
				0.25,
			autoscalingLimitMaxCu:
				override?.autoscalingLimitMaxCu ??
				projectDefaults?.autoscalingLimitMaxCu ??
				0.25,
			suspendTimeout:
				override?.suspendTimeout ??
				projectDefaults?.suspendTimeout ??
				undefined,
		};
	}
}

function snapshotFromCreateTrigger(
	triggerId: string,
	input: CreateTriggerInput,
): NeonTriggerSnapshot {
	const base = {
		triggerId,
		name: input.name,
		functionSlug: input.functionSlug,
		functionPath: input.functionPath ?? "/",
		enabled: input.enabled ?? true,
		inherited: false,
	};
	if (input.type === "storage_object_created") {
		return {
			...base,
			type: "storage_object_created",
			bucketName: input.bucketName,
			...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
		};
	}
	return {
		...base,
		type: "schedule",
		cron: input.cron,
		nextRunAt: input.enabled === false ? null : "2026-01-02T00:00:00Z",
	};
}

function applyTriggerPatch(
	found: NeonTriggerSnapshot,
	input: UpdateTriggerInput,
): void {
	if (input.name !== undefined) found.name = input.name;
	if (input.functionSlug !== undefined)
		found.functionSlug = input.functionSlug;
	if (input.functionPath !== undefined)
		found.functionPath = input.functionPath;
	if (input.enabled !== undefined) found.enabled = input.enabled;
	found.inherited = false;
	if (found.type === "schedule") {
		if (input.type === "storage_object_created") {
			throw new Error("Fake Neon: cannot change trigger type");
		}
		if (input.cron !== undefined) found.cron = input.cron;
		if (input.enabled !== undefined) {
			found.nextRunAt = input.enabled ? "2026-01-02T00:00:00Z" : null;
		}
		return;
	}
	if (input.type === "schedule") {
		throw new Error("Fake Neon: cannot change trigger type");
	}
	if (input.bucketName !== undefined) {
		found.bucketName = input.bucketName;
		if (input.prefix !== undefined) {
			found.prefix = input.prefix;
		} else {
			delete found.prefix;
		}
	} else if (input.prefix !== undefined) {
		found.prefix = input.prefix;
	}
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function publicNeonAuthSnapshot(snapshot: NeonAuthSnapshot): NeonAuthSnapshot {
	const publicSnapshot: NeonAuthSnapshot = {
		projectId: snapshot.projectId,
		jwksUrl: snapshot.jwksUrl,
	};
	if (snapshot.baseUrl) publicSnapshot.baseUrl = snapshot.baseUrl;
	if (snapshot.authProvider)
		publicSnapshot.authProvider = snapshot.authProvider;
	return publicSnapshot;
}
