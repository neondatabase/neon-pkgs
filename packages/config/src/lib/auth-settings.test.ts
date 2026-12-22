import { describe, expect, test } from "vitest";
import { assertAuthCredentials, authUpdates } from "./auth-settings.js";
import { defineConfig, resolveConfig } from "./define-config.js";
import { diffConfig, type RemoteState } from "./diff.js";
import { configInputSchema, formatZodIssues } from "./schema.js";

describe("Auth settings", () => {
	test.each([true, {}, { enabled: true }])("keeps %j a toggle", (auth) => {
		const resolved = resolveConfig(defineConfig<typeof auth>({ auth }), {
			name: "main",
			exists: true,
		});
		expect(resolved.authEnabled).toBe(true);
		expect(resolved.authSettings).toBeUndefined();
	});

	test("accepts settings with unset credentials at import", () => {
		const auth = {
			emailAndPassword: { emailVerificationMethod: "otp" },
			oauthProviders: {
				google: true,
				github: { clientId: undefined, clientSecret: undefined },
			},
			plugins: {
				magicLink: { expiresIn: 5 },
				phoneNumber: { otpExpiresIn: 600 },
				organization: { creatorRole: "owner" },
			},
			webhooks: {
				url: "http://localhost:3000",
				events: ["send.otp"],
				timeoutSeconds: 10,
			},
		} as const;
		const config = defineConfig({ auth, dataApi: true });
		expect(
			resolveConfig(config, { name: "main", exists: true }).authSettings,
		).toEqual(auth);
	});

	test.each([
		{ enabled: false, allowLocalhost: false },
		{ emailAndPassword: { emailVerificationMethod: "email" } },
		{ plugins: { magicLink: { expiresIn: 4 } } },
		{ plugins: { magicLink: { expiresIn: 1441 } } },
		{ plugins: { phoneNumber: { otpExpiresIn: 59 } } },
		{ plugins: { phoneNumber: { otpExpiresIn: 601 } } },
		{ plugins: { organization: { creatorRole: "member" } } },
		{ plugins: { organization: { organizationLimit: 0 } } },
		{ plugins: { organization: { membershipLimit: 0 } } },
		{ plugins: { oauthProvider: { mcp: {} } } },
		{ webhooks: { url: "https://example.org", events: ["invalid"] } },
		{ webhooks: { url: "https://example.org", timeoutSeconds: 0 } },
		{ webhooks: { url: "https://example.org", timeoutSeconds: 11 } },
		{ oauthProviders: { github: true } },
		{ oauthProviders: { gitlab: false } },
		{ oauthProviders: { discord: { teamId: "invalid" } } },
	])("rejects %j", (auth) => {
		expect(configInputSchema.safeParse({ auth }).success).toBe(false);
	});

	test("points to the misspelled plugin field", () => {
		const result = configInputSchema.safeParse({
			auth: { plugins: { magicLink: { expires_in: 10 } } },
		});
		if (result.success) throw new Error("accepted an unknown field");
		expect(formatZodIssues(result.error).join()).toMatch(
			/auth.plugins.magicLink.*unknown key.*expires_in.*expiresIn/,
		);
	});

	test("names nested fields on invalid union inputs", () => {
		for (const [auth, path] of [
			[
				{ oauthProviders: { github: true } },
				"auth.oauthProviders.github",
			],
			[
				{ plugins: { oauthProvider: { mcp: {} } } },
				"auth.plugins.oauthProvider.mcp.resource",
			],
			[
				{ emailAndPassword: { emailVerificationMethod: "invalid" } },
				"auth.emailAndPassword.emailVerificationMethod",
			],
		] as const) {
			const parsed = configInputSchema.safeParse({ auth });
			if (parsed.success)
				throw new Error("accepted an invalid Auth policy");
			expect(formatZodIssues(parsed.error).join()).toContain(path);
		}
	});
});

test("patches only declared drift and fills omitted fields on replacement requests", () => {
	const resource = "https://example.org/mcp";
	const url = "https://example.org/hook";
	const updates = authUpdates(
		{
			plugins: {
				oauthProvider: {
					mcp: { resource, dynamicRegistration: false },
				},
			},
			webhooks: { url, timeoutSeconds: 8 },
			emailAndPassword: { enabled: true, disableSignUp: false },
		},
		{
			oauth_provider: {
				enabled: true,
				resources: [{ identifier: "https://example.org/api" }],
				mcp: {
					resource,
					dynamic_registration: true,
					client_id_metadata_documents: true,
				},
			},
			webhooks: {
				enabled: true,
				webhook_url: url,
				enabled_events: ["user.created"],
				timeout_seconds: 5,
			},
			email_and_password: {
				enabled: true,
				disable_sign_up: true,
				require_email_verification: true,
			},
		},
		false,
		false,
	);
	expect(updates.map((update) => update.mutation)).toEqual([
		{ resource: "emailAndPassword", body: { disable_sign_up: false } },
		{
			resource: "oauthProvider",
			body: {
				mcp: {
					resource,
					dynamic_registration: false,
					client_id_metadata_documents: true,
				},
			},
		},
		{
			resource: "webhooks",
			body: {
				enabled: true,
				enabled_events: ["user.created"],
				timeout_seconds: 8,
			},
		},
	]);
});

test("keeps both webhook URLs out of plans and conflicts", () => {
	const old = crypto.randomUUID();
	const next = crypto.randomUUID();
	const remote: RemoteState = {
		projectId: "project",
		branch: { id: "br", name: "main", isDefault: true, protected: false },
		services: {
			databaseName: "db",
			authEnabled: true,
			dataApiEnabled: false,
			authSettings: {
				webhooks: {
					enabled: true,
					webhook_url: `https://example.org/?key=${old}`,
					timeout_seconds: 6,
				},
			},
		},
	};
	for (const updateExisting of [false, true]) {
		const result = diffConfig(
			{
				authEnabled: true,
				dataApiEnabled: false,
				authSettings: {
					webhooks: { url: `https://example.org/?key=${next}` },
				},
			},
			remote,
			{ updateExisting },
		);
		const output = JSON.stringify(result);
		expect([old, next].some((value) => output.includes(value))).toBe(false);
		expect(output).toContain("auth.webhooks.url");
		expect(output).toContain("(secret)");
	}
});

test("accepts embedded asterisks in a real SMTP credential", () => {
	const password = `${crypto.randomUUID()}***${crypto.randomUUID()}`;
	expect(() =>
		assertAuthCredentials({
			emailProvider: {
				host: crypto.randomUUID(),
				username: crypto.randomUUID(),
				password,
				port: 587,
				senderEmail: "auth@example.org",
			},
		}),
	).not.toThrow();
});

test("resends an unknown SMTP password only on request or alongside drift", () => {
	const password = crypto.randomUUID();
	const emailProvider = {
		port: 587,
		senderEmail: "auth@example.org",
		host: crypto.randomUUID(),
		username: crypto.randomUUID(),
		password,
	};
	const live = {
		email_provider: {
			type: "standard",
			port: 587,
			sender_email: emailProvider.senderEmail,
		},
		smtpPasswordUnknown: true,
	} as const;
	expect(authUpdates({ emailProvider }, live, false, false)).toEqual([]);
	const rotated = authUpdates({ emailProvider }, live, true, false);
	expect(rotated[0]?.mutation).toEqual({
		resource: "emailProvider",
		body: { type: "standard" },
		fields: ["password"],
	});
	expect(JSON.stringify(rotated).includes(password)).toBe(false);
	expect(
		authUpdates(
			{ emailProvider: { ...emailProvider, port: 465 } },
			live,
			false,
			false,
		)[0]?.mutation,
	).toEqual({
		resource: "emailProvider",
		body: { type: "standard", port: 465 },
		fields: ["password"],
	});
	expect(
		authUpdates(
			{ emailProvider },
			{ ...live, smtpPasswordUnknown: false },
			true,
			false,
		),
	).toEqual([]);
	expect(
		authUpdates(
			{ emailProvider },
			{ ...live, smtpPasswordUnknown: false, smtpDrift: ["password"] },
			false,
			false,
		)[0]?.changes,
	).toEqual([
		{
			field: "auth.emailProvider.password",
			current: "(secret)",
			desired: "(secret)",
		},
	]);
});

test("rejects empty and masked credentials before deploy", () => {
	for (const clientSecret of [
		"",
		"(secret)",
		"*".repeat(12),
		`****${crypto.randomUUID().slice(-4)}`,
	]) {
		expect(() =>
			assertAuthCredentials({
				oauthProviders: { github: { clientId: "app", clientSecret } },
			}),
		).toThrow("auth.oauthProviders.github.clientSecret");
	}
});

test("groups overrides by endpoint, keeps omitted settings, and redacts credentials", () => {
	const secret = crypto.randomUUID();
	const target = { name: "main", exists: true };
	const policy = resolveConfig(
		defineConfig({
			auth: {
				emailAndPassword: {
					disableSignUp: true,
					requireEmailVerification: true,
				},
				oauthProviders: {
					github: { clientId: "app", clientSecret: secret },
				},
				emailProvider: {
					host: secret,
					username: secret,
					password: secret,
					port: 587,
					senderEmail: "auth@example.org",
				},
				plugins: { magicLink: true },
			},
			dataApi: true,
		}),
		target,
	);
	const remote: RemoteState = {
		projectId: "proj",
		branch: { id: "br", name: "main", isDefault: true, protected: false },
		services: {
			databaseName: "neondb",
			authEnabled: false,
			dataApiEnabled: false,
		},
	};
	const create = diffConfig(policy, remote, { updateExisting: false });
	expect(create.plan.map((step) => step.kind)).toEqual([
		"enable-data-api",
		"enable-auth",
		"update-auth",
		"update-auth",
		"update-auth",
		"update-auth",
	]);
	remote.services.authEnabled = true;
	remote.services.dataApiEnabled = true;
	remote.services.authSettings = {
		magic_link: { enabled: true, expires_in: 40 },
		email_and_password: {
			disable_sign_up: false,
			require_email_verification: false,
			enabled: false,
		},
		oauth_providers: [{ id: "google", type: "shared" }],
	};
	const conflict = diffConfig(policy, remote, { updateExisting: false });
	expect(conflict.plan).toEqual([]);
	expect(conflict.conflicts.map((c) => c.field)).toEqual(
		expect.arrayContaining([
			"auth.emailAndPassword.requireEmailVerification",
			"auth.emailAndPassword.disableSignUp",
			"auth.oauthProviders.github.clientSecret",
			"auth.emailProvider.password",
		]),
	);
	const update = diffConfig(policy, remote, { updateExisting: true });
	expect(update.plan).toHaveLength(3);
	expect(update.conflicts).toEqual([]);
	for (const result of [create, conflict, update]) {
		expect(JSON.stringify(result).includes(secret)).toBe(false);
		expect(JSON.stringify(result)).toContain("(secret)");
	}
});
