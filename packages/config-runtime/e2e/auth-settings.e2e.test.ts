import { channel } from "node:diagnostics_channel";
import { createProject, uniqueProjectName } from "@neon/e2e-harness";
import { expect } from "vitest";
import {
	apply,
	type Config,
	type ConfigOperationOptions,
	createBranch,
	defineConfig,
	inspect,
	PushConflictError,
	plan,
} from "../src/v1.js";
import { e2eTest, makeRealApi } from "./helpers.js";

async function root(track: (project: string) => void) {
	const api = makeRealApi();
	const projectId = await createProject({
		name: uniqueProjectName("auth-settings"),
	});
	track(projectId);
	const main = (await api.listBranches(projectId)).find((b) => b.isDefault);
	if (!main) throw new Error("Missing default branch");
	const get = api.getNeonAuthSettings?.bind(api);
	if (!get) throw new Error("Missing getNeonAuthSettings");
	return { api, projectId, branchId: main.id, get };
}

async function expectAuthNoop(
	{ auth }: Config,
	options: ConfigOperationOptions,
) {
	for (const operation of [plan, apply]) {
		const result = await operation({ auth }, options);
		expect(
			result.conflicts.filter((change) =>
				change.field.startsWith("auth."),
			),
		).toEqual([]);
		expect(
			result.applied.filter(
				(change) =>
					change.identifier === "auth" && change.action !== "noop",
			),
		).toEqual([]);
	}
}

e2eTest(
	"reuses the integration name and fetches only the requested Auth resources",
	async ({ track }) => {
		const options = await root(track);
		await apply(defineConfig({ auth: { appName: "Acme" } }), options);
		const requests = channel("undici:request:create");
		const paths: string[] = [];
		const prefix = `/projects/${options.projectId}/branches/${options.branchId}/auth`;
		function record(message: unknown) {
			if (
				!message ||
				typeof message !== "object" ||
				!("request" in message)
			)
				return;
			const { request } = message;
			if (
				!request ||
				typeof request !== "object" ||
				!("path" in request) ||
				typeof request.path !== "string"
			)
				return;
			const path = request.path.split("?")[0];
			if (path.includes(prefix))
				paths.push(path.slice(path.indexOf(prefix) + prefix.length));
		}
		requests.subscribe(record);
		try {
			await plan({ auth: { appName: "Acme" } }, options);
			expect(paths.splice(0)).toEqual([""]);
			await plan(
				{ auth: { trustedOrigins: [], webhooks: false } },
				options,
			);
			expect(paths.splice(0).sort()).toEqual([
				"",
				"/domains",
				"/webhooks",
			]);
			await inspect({ ...options, authSettings: true });
			expect(paths.sort()).toEqual([
				"",
				"/domains",
				"/plugins",
				"/webhooks",
			]);
		} finally {
			requests.unsubscribe(record);
		}
	},
);

e2eTest(
	"deploys Auth settings, preserves unmanaged fields, and removes providers",
	async ({ track }) => {
		const options = await root(track);
		const { get, projectId, branchId } = options;
		const clientSecret = crypto.randomUUID();
		const host = `smtp-${crypto.randomUUID()}.example.org`;
		const username = crypto.randomUUID();
		const password = crypto.randomUUID();
		const auth = {
			appName: "Acme",
			emailAndPassword: {
				requireEmailVerification: true,
			},
			emailVerification: {
				sendOnSignUp: true,
				sendOnSignIn: false,
				autoSignInAfterVerification: true,
			},
			trustedOrigins: ["https://app.example.org"],
			allowLocalhost: false,
			socialProviders: {
				google: true,
				github: { clientId: "example-app", clientSecret },
			},
			emailProvider: {
				host,
				port: 587,
				username,
				password,
				senderEmail: "auth@example.org",
				senderName: "Acme",
			},
			plugins: {
				emailOTP: { overrideDefaultEmailVerification: true },
				magicLink: { expiresIn: 660 },
				phoneNumber: { expiresIn: 173 },
				organization: {
					creatorRole: "admin",
					sendInvitationEmail: true,
				},
			},
			webhooks: {
				url: "https://example.org/hooks/auth",
				events: ["user.created", "send.otp"],
				timeoutSeconds: 5,
			},
		} as const;
		const config = defineConfig({ auth });
		const first = await apply(config, options);
		const after = await get(projectId, branchId, auth);
		expect((await inspect(options)).config.auth).toBe(true);
		const { config: pulled } = await inspect({
			...options,
			authSettings: true,
		});
		for (const value of [first, after, pulled]) {
			for (const secret of [clientSecret, host, username, password]) {
				expect(JSON.stringify(value).includes(secret)).toBe(false);
			}
		}
		expect(after).toMatchObject({
			appName: auth.appName,
			allowLocalhost: false,
			emailAndPassword: auth.emailAndPassword,
			emailVerification: auth.emailVerification,
			emailOTP: auth.plugins.emailOTP,
			trustedOrigins: auth.trustedOrigins,
			socialProviders: expect.arrayContaining([
				expect.objectContaining({ id: "google", type: "shared" }),
				expect.objectContaining({
					id: "github",
					clientId: "example-app",
				}),
			]),
			emailProvider: {
				type: "standard",
				port: 587,
				senderEmail: "auth@example.org",
				senderName: "Acme",
			},
			smtpDrift: [],
			magicLink: { enabled: true, expiresIn: 660 },
			phoneNumber: { enabled: true, expiresIn: 173 },
			organization: {
				enabled: true,
				creatorRole: "admin",
				sendInvitationEmail: true,
			},
			webhooks: {
				enabled: true,
				url: auth.webhooks.url,
				timeoutSeconds: 5,
				events: expect.arrayContaining([...auth.webhooks.events]),
			},
		});
		expect(pulled.auth).toMatchObject({
			appName: auth.appName,
			allowLocalhost: false,
			emailAndPassword: auth.emailAndPassword,
			emailVerification: auth.emailVerification,
			trustedOrigins: auth.trustedOrigins,
			socialProviders: { google: true },
			plugins: auth.plugins,
		});
		expect(pulled.auth).not.toHaveProperty("socialProviders.github");
		expect(pulled.auth).not.toHaveProperty("emailProvider");
		expect(pulled.auth).not.toHaveProperty("webhooks");
		await expectAuthNoop(pulled, options);
		await expectAuthNoop(config, options);
		const changed = defineConfig({
			auth: {
				emailAndPassword: { requireEmailVerification: false },
				plugins: {
					emailOTP: { overrideDefaultEmailVerification: false },
				},
			},
		});
		await expect(apply(changed, options)).rejects.toBeInstanceOf(
			PushConflictError,
		);
		await apply(changed, { ...options, updateExisting: true });
		expect((await get(projectId, branchId)).emailOTP).toEqual({
			overrideDefaultEmailVerification: false,
		});
		await expectAuthNoop(changed, options);
		await expect(
			apply(defineConfig({ auth: { emailProvider: "shared" } }), {
				...options,
				updateExisting: true,
			}),
		).rejects.toThrow("overrideDefaultEmailVerification");
		await options.api.updateNeonAuthSettings?.(
			projectId,
			branchId,
			{ resource: "magicLink", body: { expiresIn: 2520 } },
			{},
		);
		await apply(
			defineConfig({
				auth: {
					socialProviders: { github: { enabled: false } },
					plugins: {
						magicLink: { disableSignUp: true },
						emailOTP: { overrideDefaultEmailVerification: true },
					},
					emailProvider: "shared",
					trustedOrigins: [],
					webhooks: { url: auth.webhooks.url, timeoutSeconds: 8 },
				},
			}),
			{ ...options, updateExisting: true },
		);
		const final = await get(projectId, branchId);
		expect(final).toMatchObject({
			emailAndPassword: { requireEmailVerification: false },
			emailVerification: auth.emailVerification,
			emailOTP: { overrideDefaultEmailVerification: true },
			socialProviders: [{ id: "google", type: "shared" }],
			emailProvider: { type: "shared" },
			trustedOrigins: [],
			magicLink: { expiresIn: 2520, disableSignUp: true },
			webhooks: {
				timeoutSeconds: 8,
				events: after.webhooks?.events,
			},
		});
		const override = { ...options, updateExisting: true };
		await apply(
			defineConfig({
				auth: {
					socialProviders: {
						google: { clientId: "example-app", clientSecret },
					},
					webhooks: false,
				},
			}),
			override,
		);
		expect(await get(projectId, branchId)).toMatchObject({
			socialProviders: [{ id: "google", type: "standard" }],
			webhooks: { enabled: false },
		});
		await apply(
			defineConfig({ auth: { socialProviders: { google: true } } }),
			override,
		);
		expect((await get(projectId, branchId)).socialProviders).toEqual([
			{ id: "google", type: "shared" },
		]);
		const link = defineConfig({
			auth: {
				emailProvider: auth.emailProvider,
				plugins: {
					emailOTP: { overrideDefaultEmailVerification: false },
				},
			},
		});
		await apply(link, override);
		expect((await get(projectId, branchId)).emailOTP).toEqual({
			overrideDefaultEmailVerification: false,
		});
		await expectAuthNoop(link, options);
	},
);

e2eTest(
	"reports completed changes without exposing credentials on a rejected update",
	async ({ track }) => {
		const options = await root(track);
		const secret = crypto.randomUUID();
		const config = defineConfig({
			auth: {
				allowLocalhost: false,
				socialProviders: {
					github: { clientId: "example-app", clientSecret: secret },
					apple: {
						clientId: "example-app",
						teamId: "example",
						keyId: "example",
						// A valid envelope reaches the API, where the invalid key must fail.
						clientSecret: `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`,
					},
				},
			},
		});
		try {
			await apply(config, options);
			throw new Error("Neon accepted an invalid Apple key");
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			expect(
				`${error.message}${error.stack}${JSON.stringify(error)}${JSON.stringify(error.cause)}`.includes(
					secret,
				),
			).toBe(false);
			expect(error.message).toMatch(
				/apple.clientSecret.*--update-existing/,
			);
			expect(error.cause).toBeUndefined();
			expect(JSON.stringify(error)).toContain(
				"auth.socialProviders.github.clientSecret",
			);
		}
	},
);

e2eTest("round-trips MCP and CIMD on a root branch", async ({ track }) => {
	const options = await root(track);
	const mcp = {
		loginPage: "https://example.org/login",
		consentPage: "https://example.org/consent",
		resources: ["https://example.org/api"],
		resource: "https://example.org/mcp",
		allowDynamicClientRegistration: true,
	};
	const config = defineConfig({
		auth: {
			trustedOrigins: ["https://example.org"],
			plugins: { mcp, cimd: true },
		},
	});
	await apply(config, options);
	expect(
		await options.get(options.projectId, options.branchId),
	).toMatchObject({
		oauthProvider: { enabled: true, ...mcp, cimd: true },
	});
	const { config: pulled } = await inspect({
		...options,
		authSettings: true,
	});
	expect(pulled.auth).toMatchObject({ plugins: { mcp, cimd: true } });
	expect(pulled.auth).not.toHaveProperty("plugins.oauthProvider");
	await expectAuthNoop(pulled, options);
	await expectAuthNoop(config, options);
});

e2eTest(
	"reports a skipped OAuth provider on a child branch",
	async ({ track }) => {
		const { api, projectId } = await root(track);
		const config = defineConfig({
			auth: { plugins: { oauthProvider: true }, allowLocalhost: false },
		});
		const { branchId, result } = await createBranch(config, {
			api,
			projectId,
			branchName: "preview",
		});
		expect(result.notices?.join()).toContain("auth.plugins.oauthProvider");
		expect(
			(await plan(config, { api, projectId, branchId })).notices,
		).toEqual(result.notices);
	},
);

e2eTest(
	"changes Auth log export independently of other settings",
	async ({ track }) => {
		const options = await root(track);
		await apply(defineConfig({ auth: { logsExport: false } }), options);
		expect(
			(await options.get(options.projectId, options.branchId)).logsExport,
		).toBe(false);
	},
);
