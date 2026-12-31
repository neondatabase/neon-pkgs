import {
	type BranchTarget,
	type CreateBranchInput,
	defineConfig,
	ErrorCode,
	isPartialBranchCreateError,
} from "@neon/config";
import { describe, expect, test } from "vitest";
import { FakeNeonApi } from "./fake-neon-api.js";
import { apply, createBranch, inspect, plan } from "./operations.js";

/** What Neon rejects a plan-gated compute setting with (seen live on a Free-plan project). */
const SUSPEND_REJECTED =
	'HTTP 412. Neon API said: "modifying the suspend interval is not permitted on this account".';
const AUTH_REJECTED = "Neon Auth is not available on this account";

/**
 * Accepts the create call but drops the compute settings it carried — an API that ignores the
 * field, which is what leaves drift for the push to fix.
 */
class IgnoresCreateComputeApi extends FakeNeonApi {
	override async createBranch(projectId: string, input: CreateBranchInput) {
		const { computeSettings, ...rest } = input;
		void computeSettings;
		return super.createBranch(projectId, rest);
	}
}

/** Rejects the create call outright, the way Neon rejects a setting the plan doesn't allow. */
class RejectsCreateApi extends FakeNeonApi {
	override async createBranch(): Promise<never> {
		throw new Error(SUSPEND_REJECTED);
	}
}

/** Creates the branch, then fails to provision the service the policy declares. */
class RejectsAuthApi extends FakeNeonApi {
	override async enableNeonAuth(): Promise<never> {
		throw new Error(AUTH_REJECTED);
	}
}

function seededFake(opts?: { protected?: boolean }) {
	return seedProjectOn(new FakeNeonApi(), opts);
}

/** Seed the shared project/branch layout onto a specific fake, preserving its subclass type. */
function seedProjectOn<T extends FakeNeonApi>(
	api: T,
	opts?: { protected?: boolean },
): { api: T; projectId: string } {
	const projectId = "proj-ops";
	api.seedProject({
		project: {
			id: projectId,
			name: "ops-test",
			regionId: "aws-us-east-1",
			pgVersion: 17,
			orgId: "org-ops",
		},
		branches: [
			{
				branch: {
					id: "br-main",
					name: "main",
					isDefault: true,
					protected: opts?.protected ?? false,
				},
			},
		],
	});
	return { api, projectId };
}

describe("Auth settings", () => {
	test("requires Apple's .p8 file contents before applying settings", async () => {
		const { api, projectId } = seededFake();
		const clientSecret = crypto.randomUUID();
		const policy = defineConfig({
			auth: {
				socialProviders: {
					apple: {
						clientId: "app",
						teamId: "team",
						keyId: "key",
						clientSecret,
					},
				},
			},
		});
		await expect(
			apply(policy, { api, projectId, branchId: "br-main" }),
		).rejects.toThrow(/auth.socialProviders.apple.clientSecret.*\.p8/);
		expect(api.history).toEqual([]);
	});

	test.each([
		"http://localhost:3000",
		"https://localhost",
		"https://127.0.0.1",
		"https://[::1]",
		"http://example.org",
	])("accepts local policy imports but rejects %s before provisioning", async (url) => {
		const { api, projectId } = seededFake();
		const policy = defineConfig({ auth: { webhooks: { url } } });
		await expect(
			createBranch(policy, { api, projectId, branchName: "dev" }),
		).rejects.toThrow("auth.webhooks.url");
		await expect(
			plan(policy, { api, projectId, branchId: "br-main" }),
		).rejects.toThrow("auth.webhooks.url");
		expect(api.history).toEqual([]);
	});

	test("rejects a fractional minute before a programmatic deploy creates anything", async () => {
		const { api, projectId } = seededFake();
		const policy = { auth: { plugins: { magicLink: { expiresIn: 301 } } } };
		await expect(
			createBranch(policy, { api, projectId, branchName: "dev" }),
		).rejects.toThrow("auth.plugins.magicLink.expiresIn");
		await expect(
			apply(policy, { api, projectId, branchId: "br-main" }),
		).rejects.toThrow("auth.plugins.magicLink.expiresIn");
		expect(
			api.history.some((call) =>
				/^(create|enable|update)/.test(call.method),
			),
		).toBe(false);
	});

	test("only the winning Data API create applies Auth defaults", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const results = await Promise.allSettled(
			["a", "b"].map((name) =>
				apply(
					defineConfig({
						dataApi: true,
						auth: {
							trustedOrigins: [`https://${name}.example.org`],
						},
					}),
					options,
				),
			),
		);
		expect(results.map((result) => result.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(
			(await api.getNeonAuthSettings(projectId, options.branchId))
				.trustedOrigins,
		).toHaveLength(1);
	});

	test.each([
		true,
		false,
	])("refuses to replace settings created between planning and enablement (Data API: %s)", async (dataApi) => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const origin = "https://other.example.org";
		await expect(
			apply(defineConfig({ auth: { trustedOrigins: [] }, dataApi }), {
				...options,
				beforeMutations: async () => {
					await apply(
						defineConfig({ auth: { trustedOrigins: [origin] } }),
						options,
					);
				},
			}),
		).rejects.toThrow("already enabled");
		expect(
			(await api.getNeonAuthSettings(projectId, options.branchId))
				.trustedOrigins,
		).toEqual([origin]);
	});

	test("includes a masked secret sent with a provider change in confirmation", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const clientSecret = crypto.randomUUID();
		const policy = (tenantId: string) =>
			defineConfig({
				auth: {
					socialProviders: {
						microsoft: { clientId: "app", clientSecret, tenantId },
					},
				},
			});
		await apply(policy("old"), options);
		await expect(
			apply(policy("new"), {
				...options,
				confirm: ({ overrides }) => {
					expect(overrides.map((c) => c.field)).toEqual([
						"auth.socialProviders.microsoft.tenantId",
						"auth.socialProviders.microsoft.clientSecret",
					]);
					expect(
						JSON.stringify(overrides).includes(clientSecret),
					).toBe(false);
					return false;
				},
			}),
		).rejects.toThrow("Aborted");
	});

	test("reports a completed Data API create when the following Auth step fails", async () => {
		const { api, projectId } = seedProjectOn(new RejectsAuthApi());
		await expect(
			apply(defineConfig({ auth: { appName: "Acme" }, dataApi: true }), {
				api,
				projectId,
				branchId: "br-main",
			}),
		).rejects.toMatchObject({
			message: expect.stringMatching(
				/neon config plan.*neon deploy.*--update-existing/,
			),
			details: {
				applied: [
					{
						kind: "service",
						identifier: "dataApi",
						action: "create",
					},
				],
			},
		});
	});

	test("disabling webhooks preserves the destination, events and timeout", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const url = `https://example.org/?key=${crypto.randomUUID()}`;
		await apply(
			defineConfig({
				auth: {
					webhooks: {
						url,
						events: ["user.created"],
						timeoutSeconds: 6,
					},
				},
			}),
			options,
		);
		const result = await apply(
			defineConfig({ auth: { webhooks: false } }),
			{ ...options, updateExisting: true },
		);
		const { webhooks } = await api.getNeonAuthSettings(
			projectId,
			options.branchId,
		);
		expect(webhooks?.url === url).toBe(true);
		expect(webhooks?.enabled).toBe(false);
		expect(webhooks?.events).toEqual(["user.created"]);
		expect(webhooks?.timeoutSeconds).toBe(6);
		expect(JSON.stringify([api.history, result]).includes(url)).toBe(false);
	});

	test("plain toggles work on an older adapter; settings fail before writes", async () => {
		const { api, projectId } = seededFake();
		Object.defineProperty(api, "getNeonAuthSettings", { value: undefined });
		const options = { api, projectId, branchId: "br-main" };
		await apply(defineConfig({ auth: true }), options);
		await apply(defineConfig({ auth: { enabled: true } }), options);
		expect(
			api.history
				.filter((c) => c.method.includes("Auth"))
				.map((c) => c.method),
		).toEqual(["getNeonAuth", "enableNeonAuth", "getNeonAuth"]);
		await expect(
			createBranch(defineConfig({ auth: { appName: "Acme" } }), {
				api,
				projectId,
				branchName: "dev",
			}),
		).rejects.toThrow("getNeonAuthSettings");
		expect(api.history.some((c) => c.method === "createBranch")).toBe(
			false,
		);
	});

	test("unset credentials fail before creating a branch or applying any settings", async () => {
		const { api, projectId } = seededFake();
		const policy = defineConfig({
			auth: {
				socialProviders: {
					apple: {
						clientId: undefined,
						teamId: undefined,
						keyId: undefined,
						clientSecret: undefined,
					},
				},
				emailProvider: {
					host: undefined,
					port: 587,
					username: undefined,
					password: undefined,
					senderEmail: "mail@example.org",
				},
			},
		});
		await expect(
			createBranch(policy, { api, projectId, branchName: "dev" }),
		).rejects.toThrow("auth.socialProviders.apple.clientSecret");
		await expect(
			apply(policy, { api, projectId, branchId: "br-main" }),
		).rejects.toThrow("auth.emailProvider.password");
		expect(api.history).toEqual([]);
	});

	test("rejects legacy providers before applying branch changes", async () => {
		const { api, projectId } = seededFake();
		api.seedNeonAuth(projectId, "br-main", {
			projectId,
			jwksUrl: "https://example.org",
			authProvider: "stack",
		});
		await expect(
			apply(
				defineConfig({
					auth: { appName: "Acme" },
					branch: () => ({ protected: true }),
				}),
				{ api, projectId, branchId: "br-main", updateExisting: true },
			),
		).rejects.toThrow(/better_auth.*stack/);
		expect(
			api.history.some(
				(c) =>
					c.method.startsWith("update") ||
					c.method === "getNeonAuthSettings",
			),
		).toBe(false);
	});

	test("reconciles defaults after enabling, and resends hidden secrets only on explicit updates", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const secret = crypto.randomUUID();
		const policy = defineConfig({
			auth: {
				socialProviders: {
					google: true,
					github: { clientId: "app", clientSecret: secret },
				},
				allowLocalhost: false,
			},
			dataApi: true,
		});
		const first = await apply(policy, options);
		expect(first.applied.map((c) => c.identifier)).toEqual([
			"main",
			"dataApi",
			"auth",
			"auth",
			"auth",
		]);
		const dryRun = await plan(policy, options);
		const second = await apply(policy, {
			...options,
			confirm: () => {
				throw new Error("Unexpected confirmation");
			},
		});
		const automatic = await apply(policy, {
			...options,
			updateExisting: true,
			resendAuthSecrets: false,
		});
		for (const result of [dryRun, second, automatic]) {
			expect(result.applied.map((c) => c.action)).toEqual(["noop"]);
		}
		const explicit = await apply(policy, {
			...options,
			updateExisting: true,
		});
		expect(explicit.applied[1]?.details?.changes).toEqual([
			{
				field: "auth.socialProviders.github.clientSecret",
				current: "(secret)",
				desired: "(secret)",
				resend: true,
			},
		]);
		expect(explicit.notices?.join()).toContain(
			"Resent auth.socialProviders.github.clientSecret",
		);
		expect(
			JSON.stringify([
				api.history,
				first,
				dryRun,
				second,
				explicit,
			]).includes(secret),
		).toBe(false);
	});

	test("can remove shared Google during provisioning and still pulls a plain toggle", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const policy = defineConfig({
			auth: { socialProviders: { google: { enabled: false } } },
		});
		await apply(policy, options);
		expect(
			(await api.getNeonAuthSettings(projectId, options.branchId))
				.socialProviders,
		).toEqual([]);
		expect((await inspect(options)).config.auth).toBe(true);
		expect(
			(await plan(policy, options)).applied.map((c) => c.action),
		).toEqual(["noop"]);
	});

	test("pulls email settings only on request and preserves omitted flags when switching to links", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		await apply(
			defineConfig({
				auth: {
					emailAndPassword: { requireEmailVerification: true },
					emailVerification: {
						sendOnSignUp: true,
						sendOnSignIn: false,
					},
					plugins: {
						emailOTP: { overrideDefaultEmailVerification: true },
					},
				},
			}),
			options,
		);
		await apply(
			defineConfig({
				auth: {
					emailProvider: {
						host: crypto.randomUUID(),
						username: crypto.randomUUID(),
						password: crypto.randomUUID(),
						port: 587,
						senderEmail: "auth@example.org",
					},
					emailVerification: { sendOnSignIn: true },
					plugins: {
						emailOTP: { overrideDefaultEmailVerification: false },
					},
				},
			}),
			{ ...options, updateExisting: true },
		);
		const before = api.history.length;
		expect((await inspect(options)).config.auth).toBe(true);
		expect(
			api.history
				.slice(before)
				.some((call) => call.method === "getNeonAuthSettings"),
		).toBe(false);
		const { config } = await inspect({ ...options, authSettings: true });
		expect(config.auth).toMatchObject({
			emailAndPassword: { requireEmailVerification: true },
			emailVerification: { sendOnSignUp: true, sendOnSignIn: true },
			plugins: { emailOTP: { overrideDefaultEmailVerification: false } },
		});
		expect((await plan(config, options)).conflicts).toEqual([]);
		expect(
			(await apply(config, options)).applied.map(
				(change) => change.action,
			),
		).toEqual(["noop"]);
	});

	test("reports redacted drift for confirmation and respects a decline", async () => {
		const { api, projectId } = seededFake();
		const options = { api, projectId, branchId: "br-main" };
		const secret = crypto.randomUUID();
		await apply(defineConfig({ auth: true }), options);
		const config = defineConfig({
			auth: {
				emailProvider: {
					host: secret,
					username: secret,
					password: secret,
					port: 587,
					senderEmail: "auth@example.org",
				},
			},
		});
		await expect(
			apply(config, {
				...options,
				confirm: (context) => {
					expect(
						context.overrides.map((item) => item.field),
					).toContain("auth.emailProvider.password");
					expect(JSON.stringify(context).includes(secret)).toBe(
						false,
					);
					return false;
				},
			}),
		).rejects.toThrow("Aborted");
		expect(
			api.history.some((c) => c.method === "updateNeonAuthSettings"),
		).toBe(false);
		try {
			await apply(config, options);
			throw new Error("Expected conflict");
		} catch (error) {
			expect(error).toHaveProperty("name", "PushConflictError");
			expect(`${error}${JSON.stringify(error)}`.includes(secret)).toBe(
				false,
			);
		}
	});
});

describe("inspect", () => {
	test("returns the selected branch's live state", async () => {
		const { api, projectId } = seededFake();
		const result = await inspect({ api, projectId, branchId: "br-main" });
		expect(result.project.name).toBe("ops-test");
		expect(result.branch.name).toBe("main");
		expect(result.config).toBeDefined();
	});

	test("reads Lakebase Search only when asked", async () => {
		const { api, projectId } = seededFake();
		api.seedExtensions(projectId, "br-main", "neondb", {
			lakebase_text: "0.1.3",
			lakebase_vector: "1.1.2",
			vector: "0.8.7",
		});
		const plain = await inspect({ api, projectId, branchId: "br-main" });
		expect(plain.config.search).toBeUndefined();
		const read = await inspect({
			api,
			projectId,
			branchId: "br-main",
			search: true,
		});
		expect(read.config.search).toBe(true);
	});
});

describe("plan", () => {
	test("computes a dry-run plan without mutating", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({ auth: {} });
		const result = await plan(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(result.dryRun).toBe(true);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					identifier: "auth",
				}),
			]),
		);
		// No mutation happened: a fresh plan still shows the same enable.
		const again = await plan(config, {
			api,
			projectId,
			branchId: "br-main",
		});
		expect(again.applied).toEqual(result.applied);
	});
});

describe("apply", () => {
	test("applies the branch policy to the selected branch", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({ auth: {} });
		const result = await apply(config, {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
		});
		expect(result.dryRun).toBe(false);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					identifier: "auth",
				}),
			]),
		);
	});

	test("surfaces drift as a PushConflictError without updateExisting", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});
		await expect(
			apply(config, { api, projectId, branchId: "br-main" }),
		).rejects.toMatchObject({ code: ErrorCode.PushConflict });
	});

	test("applies drift to a protected branch with both override flags", async () => {
		const { api, projectId } = seededFake({ protected: true });
		const config = defineConfig({
			branch: () => ({
				postgres: { computeSettings: { autoscalingLimitMaxCu: 4 } },
			}),
		});
		const result = await apply(config, {
			api,
			projectId,
			branchId: "br-main",
			updateExisting: true,
			allowProtectedBranch: true,
		});
		expect(result.dryRun).toBe(false);
		expect(api.history.some((h) => h.method === "updateEndpoint")).toBe(
			true,
		);
	});
});

describe("createBranch", () => {
	// Mirrors the reported neonctl checkout policy: settings are gated on a *new* branch.
	const devPolicy = defineConfig({
		auth: true,
		dataApi: true,
		branch: (branch) => {
			if (branch.exists) return {};
			if (branch.name.startsWith("dev")) {
				return {
					ttl: "7d",
					postgres: {
						computeSettings: {
							autoscalingLimitMinCu: 0.25,
							autoscalingLimitMaxCu: 1,
							suspendTimeout: "5m",
						},
					},
				};
			}
			return {};
		},
	});

	test("creates no branch when a required declared function env var is unset", async () => {
		const { api, projectId } = seededFake();
		const before = (await api.listBranches(projectId)).length;
		const policy = defineConfig({
			functions: {
				fn1: {
					name: "Fn",
					source: "./fn.ts",
					env: {
						TOKEN: { value: undefined, required: true },
						DSN: { value: undefined, required: "default-branch" },
					},
				},
			},
		});
		await expect(
			createBranch(policy, {
				api,
				projectId,
				branchName: "dev-1",
			}),
		).rejects.toThrow('"TOKEN" for function "fn1" is required and unset');
		expect(await api.listBranches(projectId)).toHaveLength(before);
	});

	describe("allowedOrigins as a function", () => {
		const withProductionOrigins = () => {
			const seeded = seededFake();
			seeded.api.seedRealtime(seeded.projectId, "br-main", {
				enabled: true,
				pending: false,
				allowedOrigins: ["https://app.example.com"],
			});
			return seeded;
		};

		test("replaces the list a new branch inherits, without updateExisting", async () => {
			const { api, projectId } = withProductionOrigins();
			const seen: BranchTarget[] = [];
			const { branchId, result } = await createBranch(
				defineConfig({
					preview: {
						realtime: {
							allowedOrigins: (branch) => {
								seen.push(branch);
								return [`https://${branch.name}.example.com`];
							},
						},
					},
				}),
				{ api, projectId, branchName: "pr-7" },
			);

			await expect(
				api.getProjectBranchRealtime(projectId, branchId),
			).resolves.toMatchObject({
				enabled: true,
				allowedOrigins: ["https://pr-7.example.com"],
			});
			expect(result.applied).toContainEqual(
				expect.objectContaining({
					identifier: "realtime",
					action: "update",
				}),
			);
			await expect(
				api.getProjectBranchRealtime(projectId, "br-main"),
			).resolves.toMatchObject({
				allowedOrigins: ["https://app.example.com"],
			});
			// Before the branch exists, only its name is known.
			expect(seen[0]).toEqual({ name: "pr-7", exists: false });
			expect(seen[1]).toMatchObject({
				name: "pr-7",
				id: branchId,
				exists: false,
				parentId: "br-main",
				isDefault: false,
			});
		});

		test("creates no branch when the function returns an invalid list", async () => {
			const { api, projectId } = withProductionOrigins();
			await expect(
				createBranch(
					defineConfig({
						preview: {
							realtime: {
								allowedOrigins: (branch) => [
									`${branch.name}.example.com`,
								],
							},
						},
					}),
					{ api, projectId, branchName: "pr-7" },
				),
			).rejects.toThrow(
				'preview.realtime.allowedOrigins[0] for branch "pr-7": expected "*" or an http(s) origin',
			);
			expect(await api.listBranches(projectId)).toHaveLength(1);
		});

		test("names the created branch when the function fails only once it exists", async () => {
			const { api, projectId } = withProductionOrigins();
			const error: unknown = await createBranch(
				defineConfig({
					preview: {
						realtime: {
							allowedOrigins: (branch) =>
								branch.id === undefined ? ["*"] : ["nonsense"],
						},
					},
				}),
				{ api, projectId, branchName: "pr-7" },
			).catch((err: unknown) => err);

			expect(isPartialBranchCreateError(error)).toBe(true);
			expect(error).toMatchObject({
				branchName: "pr-7",
				reason: expect.stringContaining(
					'preview.realtime.allowedOrigins[0] for branch "pr-7"',
				),
			});
		});
	});

	test("applies creation-time tuning gated on !branch.exists", async () => {
		const { api, projectId } = seededFake();
		const { branchId, branchName, result } = await createBranch(devPolicy, {
			api,
			projectId,
			branchName: "dev-1",
		});

		expect(branchName).toBe("dev-1");

		// TTL was applied (branch has an expiry).
		const branches = await api.listBranches(projectId);
		const created = branches.find((b) => b.id === branchId);
		expect(created?.expiresAt).toBeDefined();

		// Compute settings from the policy landed on the new branch's endpoint.
		const endpoints = await api.listEndpoints(projectId);
		const endpoint = endpoints.find((e) => e.branchId === branchId);
		expect(endpoint?.autoscalingLimitMaxCu).toBe(1);
		expect(endpoint?.suspendTimeout).toBe("5m");

		// Services declared at the top level were enabled too.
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
	});

	test("branches from the policy's parent", async () => {
		const { api, projectId } = seededFake();
		const main = (await api.listBranches(projectId)).find(
			(b) => b.isDefault,
		);
		const config = defineConfig({
			branch: (branch) =>
				branch.exists ? {} : { parent: "main", ttl: "1d" },
		});
		const { branchId } = await createBranch(config, {
			api,
			projectId,
			branchName: "dev-from-main",
		});
		const created = (await api.listBranches(projectId)).find(
			(b) => b.id === branchId,
		);
		expect(created?.parentId).toBe(main?.id);
	});

	test("throws when the policy names a parent that does not exist", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: (branch) => (branch.exists ? {} : { parent: "nope" }),
		});
		await expect(
			createBranch(config, { api, projectId, branchName: "dev-x" }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});

	test("throws when the branch name already exists", async () => {
		const { api, projectId } = seededFake();
		await expect(
			createBranch(defineConfig({}), {
				api,
				projectId,
				branchName: "main",
			}),
		).rejects.toMatchObject({ code: ErrorCode.Conflict });
	});

	test("carries every creation-time setting on the create call itself", async () => {
		// The point of the single call: Neon validates parent/expiry/protected/compute
		// together, so a value it rejects fails the creation instead of leaving a branch
		// behind. Anything sent afterwards would reopen that window.
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: (branch) =>
				branch.exists
					? {}
					: {
							parent: "main",
							ttl: "1d",
							protected: true,
							postgres: {
								computeSettings: { autoscalingLimitMaxCu: 4 },
							},
						},
		});

		await createBranch(config, { api, projectId, branchName: "dev-all" });

		const create = api.history.find((h) => h.method === "createBranch");
		expect(create?.args[1]).toMatchObject({
			name: "dev-all",
			parentId: "br-main",
			protected: true,
			computeSettings: { autoscalingLimitMaxCu: 4 },
		});
		expect(create?.args[1]).toHaveProperty("expiresAt", expect.any(String));
	});

	test("leaves nothing for a follow-up branch or endpoint update", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: (branch) =>
				branch.exists
					? {}
					: {
							ttl: "1d",
							protected: true,
							postgres: {
								computeSettings: { autoscalingLimitMaxCu: 4 },
							},
						},
		});

		await createBranch(config, { api, projectId, branchName: "dev-once" });

		expect(api.history.map((h) => h.method)).not.toContain("updateBranch");
		expect(api.history.map((h) => h.method)).not.toContain(
			"updateEndpoint",
		);
	});

	test("reports the settings the create call applied", async () => {
		// Applying a setting at creation instead of in a follow-up call must not make it
		// disappear from the summary, so these are reported like any other applied change.
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: (branch) =>
				branch.exists
					? {}
					: {
							parent: "main",
							ttl: "1d",
							protected: true,
							postgres: {
								computeSettings: { autoscalingLimitMaxCu: 4 },
							},
						},
		});

		const { result } = await createBranch(config, {
			api,
			projectId,
			branchName: "dev-report",
		});

		// Non-noop only: the push contributes a `noop` for the branch whose settings already
		// match (they were applied at creation), and reporting filters those out.
		const branchChanges = result.applied.filter(
			(c) => c.kind === "branch" && c.action !== "noop",
		);
		expect(branchChanges).toEqual([
			{
				kind: "branch",
				action: "create",
				identifier: "dev-report",
				details: { field: "parent", parent: "main" },
			},
			{
				kind: "branch",
				action: "create",
				identifier: "dev-report",
				details: { field: "ttl", expiresAt: expect.any(String) },
			},
			{
				kind: "branch",
				action: "create",
				identifier: "dev-report",
				details: { field: "protected", protected: true },
			},
			{
				kind: "branch",
				action: "create",
				identifier: "dev-report",
				details: {
					field: "computeSettings",
					settings: { autoscalingLimitMaxCu: 4 },
				},
			},
		]);
	});

	test("reports no branch settings for a policy that declares none", async () => {
		// Services only: nothing was tuned at creation, so nothing is claimed to be.
		const { api, projectId } = seededFake();
		const { result } = await createBranch(defineConfig({ auth: true }), {
			api,
			projectId,
			branchName: "dev-services",
		});

		expect(
			result.applied.filter(
				(c) => c.kind === "branch" && c.action !== "noop",
			),
		).toEqual([]);
		expect(result.applied).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "service",
					identifier: "auth",
				}),
			]),
		);
	});

	test("does not claim a parent the policy never named", async () => {
		// Falling back to the project's default branch isn't a policy decision, so reporting
		// it as one would put a `parent` line in the summary the user never asked for.
		const { api, projectId } = seededFake();
		const config = defineConfig({
			branch: (branch) => (branch.exists ? {} : { ttl: "1d" }),
		});

		const { result } = await createBranch(config, {
			api,
			projectId,
			branchName: "dev-default-parent",
		});

		expect(
			result.applied.filter((c) => c.details?.field === "parent"),
		).toEqual([]);
	});

	test("reports a setting the create call did not take exactly once", async () => {
		// An API that accepts the create-time compute but doesn't apply it leaves drift for
		// the push to fix. The push change is what actually happened, so it must supersede
		// the create-time claim rather than being listed alongside it.
		const { api, projectId } = seedProjectOn(new IgnoresCreateComputeApi());
		const config = defineConfig({
			branch: (branch) =>
				branch.exists
					? {}
					: {
							postgres: {
								computeSettings: { autoscalingLimitMaxCu: 4 },
							},
						},
		});

		const { result } = await createBranch(config, {
			api,
			projectId,
			branchName: "dev-drift",
		});

		const compute = result.applied.filter(
			(c) => c.details?.field === "computeSettings",
		);
		expect(compute).toHaveLength(1);
		expect(compute[0]?.action).toBe("update");
		expect(api.history.map((h) => h.method)).toContain("updateEndpoint");
	});

	test("a setting Neon rejects fails the creation with no branch left behind", async () => {
		// The whole reason the settings ride along on the create call: the failure happens
		// before anything exists, so there is nothing half-configured to clean up and the
		// caller sees the API's own error rather than a partial-create.
		const { api, projectId } = seedProjectOn(new RejectsCreateApi());
		const config = defineConfig({
			branch: (branch) =>
				branch.exists
					? {}
					: {
							postgres: {
								computeSettings: { suspendTimeout: "5m" },
							},
						},
		});

		const error = await createBranch(config, {
			api,
			projectId,
			branchName: "dev-rejected",
		}).catch((err: unknown) => err);

		expect(isPartialBranchCreateError(error)).toBe(false);
		expect((error as Error).message).toContain(SUSPEND_REJECTED);
		expect((await api.listBranches(projectId)).map((b) => b.name)).toEqual([
			"main",
		]);
	});

	test("a service that fails after creation still reports the created branch", async () => {
		// Services have no create-time equivalent, so this window stays open: the branch is
		// real and its id has to survive the failure for the caller to pin and report it.
		const { api, projectId } = seedProjectOn(new RejectsAuthApi());

		const error = await createBranch(defineConfig({ auth: true }), {
			api,
			projectId,
			branchName: "dev-service-fail",
		}).catch((err: unknown) => err);

		expect(isPartialBranchCreateError(error)).toBe(true);
		if (!isPartialBranchCreateError(error)) return;
		expect(error.branchName).toBe("dev-service-fail");
		expect(error.reason).toContain(AUTH_REJECTED);
		const branch = (await api.listBranches(projectId)).find(
			(b) => b.id === error.branchId,
		);
		expect(branch?.name).toBe("dev-service-fail");
	});
});

describe("branch not found (id-only lookup)", () => {
	test("inspect throws BranchNotFound for an unknown id", async () => {
		const { api, projectId } = seededFake();
		await expect(
			inspect({ api, projectId, branchId: "br-does-not-exist" }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});

	test("plan throws BranchNotFound for an unknown id", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({});
		await expect(
			plan(config, { api, projectId, branchId: "br-does-not-exist" }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});

	test("apply throws BranchNotFound for an unknown id", async () => {
		const { api, projectId } = seededFake();
		const config = defineConfig({});
		await expect(
			apply(config, { api, projectId, branchId: "br-does-not-exist" }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});

	test("inspect rejects a branch name (ids only)", async () => {
		const { api, projectId } = seededFake();
		// "main" is the branch NAME; lookups match by id only, so this must fail.
		await expect(
			inspect({ api, projectId, branchId: "main" }),
		).rejects.toMatchObject({ code: ErrorCode.BranchNotFound });
	});
});
