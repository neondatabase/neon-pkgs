import { createProject, uniqueProjectName } from "@neon/e2e-harness";
import { expect } from "vitest";
import {
	apply,
	createBranch,
	defineConfig,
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
			name: "Acme",
			emailAndPassword: {
				requireEmailVerification: true,
				emailVerificationMethod: "otp",
			},
			trustedDomains: ["https://app.example.org"],
			allowLocalhost: false,
			oauthProviders: {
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
				magicLink: { expiresIn: 10 },
				phoneNumber: true,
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
		for (const value of [first, after]) {
			for (const secret of [clientSecret, host, username, password]) {
				expect(JSON.stringify(value).includes(secret)).toBe(false);
			}
		}
		expect(after).toMatchObject({
			name: "Acme",
			allow_localhost: false,
			email_and_password: {
				require_email_verification: true,
				email_verification_method: "otp",
			},
			trustedDomains: [...auth.trustedDomains],
			oauth_providers: expect.arrayContaining([
				expect.objectContaining({ id: "google", type: "shared" }),
				expect.objectContaining({
					id: "github",
					client_id: "example-app",
				}),
			]),
			email_provider: {
				type: "standard",
				port: 587,
				sender_email: "auth@example.org",
				sender_name: "Acme",
			},
			smtpDrift: [],
			magic_link: { enabled: true, expires_in: 10 },
			phone_number: { enabled: true },
			organization: {
				enabled: true,
				creator_role: "admin",
				send_invitation_email: true,
			},
			webhooks: {
				enabled: true,
				webhook_url: auth.webhooks.url,
				timeout_seconds: 5,
				enabled_events: expect.arrayContaining([
					...auth.webhooks.events,
				]),
			},
		});
		expect(
			(await apply(config, options)).applied.every(
				(change) => change.action === "noop",
			),
		).toBe(true);
		const changed = defineConfig({
			auth: { emailAndPassword: { requireEmailVerification: false } },
		});
		await expect(apply(changed, options)).rejects.toBeInstanceOf(
			PushConflictError,
		);
		await apply(changed, { ...options, updateExisting: true });
		await options.api.updateNeonAuthSettings?.(
			projectId,
			branchId,
			{ resource: "magicLink", body: { expires_in: 42 } },
			{},
		);
		await apply(
			defineConfig({
				auth: {
					oauthProviders: { github: false },
					plugins: { magicLink: { disableSignUp: true } },
					emailProvider: "shared",
					trustedDomains: [],
					webhooks: { url: auth.webhooks.url, timeoutSeconds: 8 },
				},
			}),
			{ ...options, updateExisting: true },
		);
		const final = await get(projectId, branchId, auth);
		expect(final).toMatchObject({
			email_and_password: {
				require_email_verification: false,
				email_verification_method: "otp",
			},
			oauth_providers: [{ id: "google", type: "shared" }],
			email_provider: { type: "shared" },
			trustedDomains: [],
			magic_link: { expires_in: 42, disable_sign_up: true },
			webhooks: {
				timeout_seconds: 8,
				enabled_events: after.webhooks?.enabled_events,
			},
		});
		const override = { ...options, updateExisting: true };
		await apply(
			defineConfig({
				auth: {
					oauthProviders: {
						google: { clientId: "example-app", clientSecret },
					},
					webhooks: false,
				},
			}),
			override,
		);
		expect(await get(projectId, branchId, auth)).toMatchObject({
			oauth_providers: [{ id: "google", type: "standard" }],
			webhooks: { enabled: false },
		});
		await apply(
			defineConfig({ auth: { oauthProviders: { google: true } } }),
			override,
		);
		expect((await get(projectId, branchId, {})).oauth_providers).toEqual([
			{ id: "google", type: "shared" },
		]);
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
				oauthProviders: {
					github: { clientId: "example-app", clientSecret: secret },
					apple: {
						clientId: "example-app",
						teamId: "example",
						keyId: "example",
						clientSecret: secret,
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
				"auth.oauthProviders.github.clientSecret",
			);
		}
	},
);

e2eTest("configures the OAuth provider on a root branch", async ({ track }) => {
	const options = await root(track);
	const config = defineConfig({
		auth: {
			trustedDomains: ["https://example.org"],
			plugins: {
				oauthProvider: {
					loginPage: "https://example.org/login",
					consentPage: "https://example.org/consent",
					resources: [{ identifier: "https://example.org/api" }],
					mcp: {
						resource: "https://example.org/mcp",
						clientIdMetadataDocuments: true,
					},
				},
			},
		},
	});
	await apply(config, options);
	expect(
		(await plan(config, options)).applied.every(
			(change) => change.action === "noop",
		),
	).toBe(true);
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
			(await options.get(options.projectId, options.branchId, {}))
				.logs_export?.enabled,
		).toBe(false);
	},
);
