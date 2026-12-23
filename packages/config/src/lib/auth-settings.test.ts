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
			socialProviders: {
				google: true,
				github: { clientId: undefined, clientSecret: undefined },
			},
			plugins: {
				emailOTP: { overrideDefaultEmailVerification: true },
				magicLink: { expiresIn: 300 },
				phoneNumber: { expiresIn: 600 },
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
		300, 86400,
	])("accepts a magic link lifetime of %i seconds", (expiresIn) => {
		const auth = { plugins: { magicLink: { expiresIn } } };
		expect(configInputSchema.parse({ auth }).auth).toEqual(auth);
	});

	test.each([
		{ enabled: false, allowLocalhost: false },
		{ appName: "a".repeat(257) },
		{ trustedOrigins: ["invalid origin"] },
		{ trustedOrigins: ["https://app.example.org/path"] },
		{ trustedOrigins: ["https://app-*.example.org"] },
		{ plugins: { emailOTP: {} } },
		{ plugins: { emailOTP: { overrideDefaultEmailVerification: "otp" } } },
		{ plugins: { magicLink: { expiresIn: 240 } } },
		{ plugins: { magicLink: { expiresIn: 301 } } },
		{ plugins: { magicLink: { expiresIn: 86460 } } },
		{ plugins: { phoneNumber: { expiresIn: 59 } } },
		{ plugins: { phoneNumber: { expiresIn: 601 } } },
		{ plugins: { organization: { creatorRole: "member" } } },
		{ plugins: { organization: { organizationLimit: 0 } } },
		{ plugins: { organization: { membershipLimit: 0 } } },
		{ plugins: { mcp: {} } },
		{ plugins: { cimd: true } },
		{
			plugins: {
				oauthProvider: true,
				mcp: { resource: "https://example.org/mcp" },
			},
		},
		{ webhooks: { url: "https://example.org", events: ["invalid"] } },
		{ webhooks: { url: "https://example.org", timeoutSeconds: 0 } },
		{ webhooks: { url: "https://example.org", timeoutSeconds: 11 } },
		{ socialProviders: { github: true } },
		{ socialProviders: { gitlab: { enabled: false } } },
		{
			socialProviders: {
				discord: {
					clientId: "app",
					clientSecret: undefined,
					teamId: "invalid",
				},
			},
		},
	])("rejects %j", (auth) => {
		expect(configInputSchema.safeParse({ auth }).success).toBe(false);
	});

	test("accepts exact and wildcard origins and a 256-character name", () => {
		defineConfig({
			auth: {
				appName: "a".repeat(256),
				trustedOrigins: [
					"https://app.example.org",
					"https://*.preview.example.org",
					"http://localhost:3000",
				],
			},
		});
	});

	test("points to the misspelled plugin field", () => {
		const result = configInputSchema.safeParse({
			auth: { plugins: { magicLink: { expires_in: 600 } } },
		});
		if (result.success) throw new Error("accepted an unknown field");
		expect(formatZodIssues(result.error).join()).toMatch(
			/auth.plugins.magicLink.*unknown key.*expires_in.*expiresIn/,
		);
	});

	test("names nested fields on invalid union inputs", () => {
		for (const [auth, path] of [
			[
				{ socialProviders: { github: true } },
				"auth.socialProviders.github",
			],
			[{ plugins: { mcp: {} } }, "auth.plugins.mcp.resource"],
			[
				{
					plugins: {
						emailOTP: {
							overrideDefaultEmailVerification: "invalid",
						},
					},
				},
				"auth.plugins.emailOTP.overrideDefaultEmailVerification",
			],
		] as const) {
			const parsed = configInputSchema.safeParse({ auth });
			if (parsed.success)
				throw new Error("accepted an invalid Auth policy");
			expect(formatZodIssues(parsed.error).join()).toContain(path);
		}
	});
});

test.each([
	"magicLink",
	"phoneNumber",
] as const)("reports %s conflicts and plan steps in seconds", (plugin) => {
	const policy = {
		authEnabled: true,
		dataApiEnabled: false,
		authSettings: { plugins: { [plugin]: { expiresIn: 600 } } },
	};
	const remote: RemoteState = {
		projectId: "project",
		branch: { id: "br", name: "main", isDefault: true, protected: false },
		services: {
			databaseName: "db",
			authEnabled: true,
			dataApiEnabled: false,
			authSettings: { [plugin]: { enabled: true, expiresIn: 300 } },
		},
	};
	const change = {
		field: `auth.plugins.${plugin}.expiresIn`,
		current: 300,
		desired: 600,
	};
	const conflict = diffConfig(policy, remote, { updateExisting: false });
	expect(conflict.plan).toEqual([]);
	expect(conflict.conflicts).toMatchObject([change]);
	const update = diffConfig(policy, remote, { updateExisting: true });
	expect(update.conflicts).toEqual([]);
	expect(update.plan).toMatchObject([
		{
			kind: "update-auth",
			mutation: { resource: plugin, body: { expiresIn: 600 } },
			changes: [change],
		},
	]);
	expect(JSON.stringify([conflict, update])).not.toContain("_");
});

test("groups only changed email settings into one mutation", () => {
	const updates = authUpdates(
		{
			emailAndPassword: { enabled: true, disableSignUp: false },
			emailVerification: { sendOnSignUp: true, sendOnSignIn: false },
			plugins: { emailOTP: { overrideDefaultEmailVerification: true } },
		},
		{
			emailAndPassword: {
				enabled: true,
				disableSignUp: true,
				requireEmailVerification: true,
			},
			emailVerification: {
				sendOnSignUp: false,
				sendOnSignIn: false,
				autoSignInAfterVerification: true,
			},
			emailOTP: { overrideDefaultEmailVerification: false },
		},
		false,
		false,
	);
	expect(updates.map((update) => update.mutation)).toStrictEqual([
		{
			resource: "emailAndPassword",
			body: {
				emailAndPassword: { disableSignUp: false },
				emailVerification: { sendOnSignUp: true },
				emailOTP: { overrideDefaultEmailVerification: true },
			},
		},
	]);
	expect(updates[0]?.changes.map(({ field }) => field).sort()).toEqual([
		"auth.emailAndPassword.disableSignUp",
		"auth.emailVerification.sendOnSignUp",
		"auth.plugins.emailOTP.overrideDefaultEmailVerification",
	]);
});

test("patches only declared drift and fills omitted fields on replacement requests", () => {
	const resource = "https://example.org/mcp";
	const url = "https://example.org/hook";
	const updates = authUpdates(
		{
			plugins: {
				mcp: { resource, allowDynamicClientRegistration: false },
			},
			webhooks: { url, timeoutSeconds: 8 },
			emailAndPassword: { enabled: true, disableSignUp: false },
		},
		{
			oauthProvider: {
				enabled: true,
				resources: ["https://example.org/api"],
				resource,
				allowDynamicClientRegistration: true,
				cimd: true,
			},
			webhooks: {
				enabled: true,
				url,
				events: ["user.created"],
				timeoutSeconds: 5,
			},
			emailAndPassword: {
				enabled: true,
				disableSignUp: true,
				requireEmailVerification: true,
			},
		},
		false,
		false,
	);
	expect(updates.map((update) => update.mutation)).toStrictEqual([
		{
			resource: "emailAndPassword",
			body: { emailAndPassword: { disableSignUp: false } },
		},
		{
			resource: "oauthProvider",
			body: {
				resource,
				allowDynamicClientRegistration: false,
				cimd: true,
			},
		},
		{
			resource: "webhooks",
			body: {
				enabled: true,
				events: ["user.created"],
				timeoutSeconds: 8,
			},
		},
	]);
});

test("replaces OAuth resources with the declared URLs", () => {
	const resources = ["https://example.org/api", "https://example.org/other"];
	const updates = authUpdates(
		{ plugins: { oauthProvider: { resources } } },
		{
			oauthProvider: {
				enabled: true,
				resources: ["https://example.org/api"],
			},
		},
		false,
		false,
	);
	expect(updates.map(({ mutation }) => mutation)).toStrictEqual([
		{ resource: "oauthProvider", body: { resources } },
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
					url: `https://example.org/?key=${old}`,
					timeoutSeconds: 6,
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
		emailProvider: {
			type: "standard",
			port: 587,
			senderEmail: emailProvider.senderEmail,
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
				socialProviders: { github: { clientId: "app", clientSecret } },
			}),
		).toThrow("auth.socialProviders.github.clientSecret");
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
				socialProviders: {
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
		magicLink: { enabled: true, expiresIn: 2400 },
		emailAndPassword: {
			disableSignUp: false,
			requireEmailVerification: false,
			enabled: false,
		},
		socialProviders: [{ id: "google", type: "shared" }],
	};
	const conflict = diffConfig(policy, remote, { updateExisting: false });
	expect(conflict.plan).toEqual([]);
	expect(conflict.conflicts.map((c) => c.field)).toEqual(
		expect.arrayContaining([
			"auth.emailAndPassword.requireEmailVerification",
			"auth.emailAndPassword.disableSignUp",
			"auth.socialProviders.github.clientSecret",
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
