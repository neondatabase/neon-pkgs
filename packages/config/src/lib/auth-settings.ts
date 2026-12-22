import type {
	NeonAuthEmailAndPasswordConfigUpdate,
	NeonAuthMagicLinkConfigUpdate,
	NeonAuthOAuthProviderConfig,
	NeonAuthOAuthProviderConfigUpdate,
	NeonAuthOauthProvider,
	NeonAuthOauthProviderId,
	NeonAuthOrganizationConfigUpdate,
	NeonAuthPhoneNumberConfigUpdate,
	NeonAuthUpdateOAuthProviderRequest,
	NeonAuthWebhookConfig,
	StandardEmailServer,
} from "@neon/sdk";
import { ConfigValidationError } from "./errors.js";
import type { AuthConfig, AuthInput, ConflictReport } from "./types.js";

const providers = [
	"google",
	"github",
	"microsoft",
	"apple",
	"discord",
	"vercel",
] as const;
const smtpFields = ["host", "username", "password"] as const;
type SmtpField = (typeof smtpFields)[number];
type SmtpSettings = Omit<StandardEmailServer, SmtpField>;
type ProviderSettings = Omit<
	NeonAuthUpdateOAuthProviderRequest,
	"client_secret"
>;
type Change = Pick<ConflictReport, "field" | "current" | "desired"> & {
	resend?: boolean;
};
type AddUpdate = (mutation: AuthMutation, changes: Change[]) => void;

export interface NeonAuthSettingsSnapshot {
	name?: string;
	allow_localhost?: boolean;
	logs_export?: { enabled: boolean };
	trustedDomains?: string[];
	webhooks?: NeonAuthWebhookConfig;
	email_and_password?: NeonAuthEmailAndPasswordConfigUpdate;
	magic_link?: NeonAuthMagicLinkConfigUpdate;
	organization?: NeonAuthOrganizationConfigUpdate;
	phone_number?: NeonAuthPhoneNumberConfigUpdate;
	oauth_provider?: NeonAuthOAuthProviderConfig;
	oauth_providers?: Omit<NeonAuthOauthProvider, "client_secret">[];
	email_provider?: { type: "shared" } | ({ type: "standard" } & SmtpSettings);
	/** Compared inside the adapter, while the live credentials are still available. */
	smtpDrift?: SmtpField[];
	smtpPasswordUnknown?: boolean;
}

export type AuthMutation =
	| { resource: "name"; name: string }
	| { resource: "allowLocalhost" | "logsExport"; enabled: boolean }
	| { resource: "trustedDomains"; domain: string; action: "add" | "remove" }
	| {
			resource: "emailAndPassword";
			body: NeonAuthEmailAndPasswordConfigUpdate;
	  }
	| { resource: "magicLink"; body: NeonAuthMagicLinkConfigUpdate }
	| { resource: "phoneNumber"; body: NeonAuthPhoneNumberConfigUpdate }
	| { resource: "organization"; body: NeonAuthOrganizationConfigUpdate }
	| { resource: "oauthProvider"; body: NeonAuthOAuthProviderConfigUpdate }
	| { resource: "webhooks"; body: Omit<NeonAuthWebhookConfig, "webhook_url"> }
	| {
			resource: "emailProvider";
			body: { type: "shared" } | ({ type: "standard" } & SmtpSettings);
			fields: SmtpField[];
	  }
	| {
			resource: "oauthProviders";
			id: NeonAuthOauthProviderId;
			action: "add" | "remove" | "update";
			body?: ProviderSettings;
	  };

export interface AuthUpdate {
	mutation: AuthMutation;
	changes: Change[];
}

export function unknownSecret(value: string | undefined): boolean {
	// Neon can return four mask characters followed by the last four characters.
	return (
		!value?.trim() || /^(?:[*•]{3,}|[*•]{4}.{4}|\(secret\))$/s.test(value)
	);
}

export function assertAuthCredentials(auth: AuthInput | undefined): void {
	if (typeof auth !== "object") return;
	const issues: string[] = [];
	function check(path: string, value: string | undefined) {
		if (unknownSecret(value))
			issues.push(
				`auth.${path} is required for deployment. Supply an unmasked value.`,
			);
	}
	for (const id of providers) {
		const entry = auth.oauthProviders?.[id];
		if (typeof entry !== "object") continue;
		check(`oauthProviders.${id}.clientId`, entry.clientId);
		check(`oauthProviders.${id}.clientSecret`, entry.clientSecret);
	}
	const apple = auth.oauthProviders?.apple;
	if (apple) {
		check("oauthProviders.apple.teamId", apple.teamId);
		check("oauthProviders.apple.keyId", apple.keyId);
	}
	const smtp = auth.emailProvider;
	if (typeof smtp === "object") {
		for (const field of smtpFields)
			check(`emailProvider.${field}`, smtp[field]);
	}
	if (issues.length) throw new ConfigValidationError(issues);
}

function fieldName(key: string): string {
	if (key === "enabled_events") return "events";
	return key
		.replace(/^(apple|microsoft)_/, "")
		.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function patch<T extends object>(
	prefix: string,
	current: object | undefined,
	desired: T,
) {
	const changes: Change[] = [];
	const body: Partial<T> = {};
	const before = new Map<string, unknown>(Object.entries(current ?? {}));
	for (const key in desired) {
		const value = desired[key];
		const prior = before.get(key);
		if (
			value === undefined ||
			JSON.stringify(prior) === JSON.stringify(value)
		)
			continue;
		body[key] = value;
		changes.push({
			field: `auth.${prefix}.${fieldName(key)}`,
			current: prior,
			desired: value,
		});
	}
	return { body, changes };
}

function secretChange(field: string, exists: boolean, masked = false): Change {
	return {
		field: `auth.${field}`,
		current: exists ? "(secret)" : undefined,
		desired: "(secret)",
		...(exists && masked ? { resend: true } : {}),
	};
}

function plugin<T extends { enabled?: boolean }>(input: T | boolean) {
	const options: Partial<T> = typeof input === "object" ? input : {};
	return {
		...options,
		enabled: input !== false && options.enabled !== false,
	};
}

export function authUpdates(
	auth: AuthConfig,
	live: NeonAuthSettingsSnapshot | undefined,
	rotate: boolean,
	child: boolean,
): AuthUpdate[] {
	const updates: AuthUpdate[] = [];
	function add(mutation: AuthMutation, changes: Change[]) {
		if (changes.length) updates.push({ mutation, changes });
	}
	const {
		name,
		allowLocalhost,
		logsExport,
		emailAndPassword: email,
		plugins,
		webhooks,
	} = auth;
	if (name !== undefined && name !== live?.name)
		add({ resource: "name", name }, [
			{ field: "auth.name", current: live?.name, desired: name },
		]);
	if (
		allowLocalhost !== undefined &&
		allowLocalhost !== live?.allow_localhost
	)
		add({ resource: "allowLocalhost", enabled: allowLocalhost }, [
			{
				field: "auth.allowLocalhost",
				current: live?.allow_localhost,
				desired: allowLocalhost,
			},
		]);
	if (logsExport !== undefined && logsExport !== live?.logs_export?.enabled)
		add({ resource: "logsExport", enabled: logsExport }, [
			{
				field: "auth.logsExport",
				current: live?.logs_export?.enabled,
				desired: logsExport,
			},
		]);
	if (email) {
		const { body, changes } = patch(
			"emailAndPassword",
			live?.email_and_password,
			{
				enabled: email.enabled,
				email_verification_method: email.emailVerificationMethod,
				require_email_verification: email.requireEmailVerification,
				auto_sign_in_after_verification:
					email.autoSignInAfterVerification,
				send_verification_email_on_sign_up:
					email.sendVerificationEmailOnSignUp,
				send_verification_email_on_sign_in:
					email.sendVerificationEmailOnSignIn,
				disable_sign_up: email.disableSignUp,
				revoke_sessions_on_password_reset:
					email.revokeSessionsOnPasswordReset,
			},
		);
		add({ resource: "emailAndPassword", body }, changes);
	}
	if (auth.trustedDomains) {
		const before = new Set(live?.trustedDomains);
		const after = new Set(auth.trustedDomains);
		for (const domain of new Set([...after, ...before])) {
			if (before.has(domain) === after.has(domain)) continue;
			add(
				{
					resource: "trustedDomains",
					domain,
					action: after.has(domain) ? "add" : "remove",
				},
				[
					{
						field: "auth.trustedDomains",
						current: before.has(domain) ? domain : undefined,
						desired: after.has(domain) ? domain : null,
					},
				],
			);
		}
	}
	diffProviders(auth, live, rotate, add);
	diffEmailProvider(auth.emailProvider, live, rotate, add);
	if (plugins) diffPlugins(plugins, live, child, add);
	if (webhooks !== undefined) {
		const enabled = webhooks !== false;
		const { webhook_url: currentUrl, ...current } = live?.webhooks ?? {};
		const { body, changes } = patch("webhooks", live?.webhooks, {
			enabled,
			enabled_events:
				enabled && webhooks.events ? [...webhooks.events] : undefined,
			timeout_seconds: enabled ? webhooks.timeoutSeconds : undefined,
		});
		// A webhook destination can carry a token in its path or query.
		if (enabled && webhooks.url !== currentUrl)
			changes.push(secretChange("webhooks.url", !!currentUrl));
		add(
			{
				resource: "webhooks",
				body: { ...current, ...body, enabled },
			},
			changes,
		);
	}
	return updates;
}

function diffProviders(
	auth: AuthConfig,
	live: NeonAuthSettingsSnapshot | undefined,
	rotate: boolean,
	add: AddUpdate,
) {
	for (const id of providers) {
		const desired = auth.oauthProviders?.[id];
		if (desired === undefined) continue;
		const current = live?.oauth_providers?.find(
			(provider) => provider.id === id,
		);
		const prefix = `oauthProviders.${id}`;
		if (
			desired === false ||
			(desired === true && current?.type === "standard")
		) {
			if (current || !live)
				add({ resource: "oauthProviders", id, action: "remove" }, [
					{
						field: `auth.${prefix}`,
						current: current?.type,
						desired: false,
					},
				]);
		}
		if (desired === true && current?.type !== "shared") {
			add({ resource: "oauthProviders", id, action: "add" }, [
				{ field: `auth.${prefix}`, current: false, desired: "shared" },
			]);
		}
		if (typeof desired !== "object") continue;
		const { body, changes } = patch(prefix, current, {
			client_id: desired.clientId,
			microsoft_tenant_id:
				"tenantId" in desired ? desired.tenantId : undefined,
			apple_team_id: "teamId" in desired ? desired.teamId : undefined,
			apple_key_id: "keyId" in desired ? desired.keyId : undefined,
		});
		if (!changes.length && !rotate && current?.type === "standard")
			continue;
		if ("keyId" in desired) body.apple_key_id = desired.keyId;
		changes.push(
			secretChange(
				`${prefix}.clientSecret`,
				current?.type === "standard",
				true,
			),
		);
		add(
			{
				resource: "oauthProviders",
				id,
				action: current ? "update" : "add",
				body,
			},
			changes,
		);
	}
}

function diffEmailProvider(
	smtp: AuthConfig["emailProvider"],
	live: NeonAuthSettingsSnapshot | undefined,
	rotate: boolean,
	add: AddUpdate,
) {
	const server = live?.email_provider;
	if (smtp === "shared" && server?.type !== "shared") {
		add(
			{ resource: "emailProvider", body: { type: "shared" }, fields: [] },
			[
				{
					field: "auth.emailProvider",
					current: server?.type,
					desired: "shared",
				},
			],
		);
	} else if (typeof smtp === "object") {
		const { body, changes } = patch("emailProvider", server, {
			port: smtp.port,
			sender_email: smtp.senderEmail,
			sender_name: smtp.senderName,
		});
		const existing = server?.type === "standard";
		const fields = existing
			? [...(live?.smtpDrift ?? [])]
			: [...smtpFields];
		if (
			live?.smtpPasswordUnknown &&
			(rotate || fields.length || changes.length)
		)
			fields.push("password");
		for (const field of fields)
			changes.push(
				secretChange(
					`emailProvider.${field}`,
					existing,
					field === "password" && live?.smtpPasswordUnknown,
				),
			);
		add(
			{
				resource: "emailProvider",
				body: { type: "standard", ...body },
				fields,
			},
			changes,
		);
	}
}

function diffPlugins(
	plugins: NonNullable<AuthConfig["plugins"]>,
	live: NeonAuthSettingsSnapshot | undefined,
	child: boolean,
	add: AddUpdate,
) {
	if (plugins.magicLink !== undefined) {
		const p = plugin(plugins.magicLink);
		const { body, changes } = patch("plugins.magicLink", live?.magic_link, {
			enabled: p.enabled,
			expires_in: p.expiresIn,
			disable_sign_up: p.disableSignUp,
		});
		add({ resource: "magicLink", body }, changes);
	}
	if (plugins.phoneNumber !== undefined) {
		const p = plugin(plugins.phoneNumber);
		const { body, changes } = patch(
			"plugins.phoneNumber",
			live?.phone_number,
			{
				enabled: p.enabled,
				otp_expires_in: p.otpExpiresIn,
			},
		);
		add({ resource: "phoneNumber", body }, changes);
	}
	if (plugins.organization !== undefined) {
		const p = plugin(plugins.organization);
		const { body, changes } = patch(
			"plugins.organization",
			live?.organization,
			{
				enabled: p.enabled,
				organization_limit: p.organizationLimit,
				membership_limit: p.membershipLimit,
				creator_role: p.creatorRole,
				send_invitation_email: p.sendInvitationEmail,
			},
		);
		add({ resource: "organization", body }, changes);
	}
	if (plugins.oauthProvider !== undefined && !child) {
		const p = plugin(plugins.oauthProvider);
		const current = live?.oauth_provider;
		const { body, changes } = patch("plugins.oauthProvider", current, {
			enabled: p.enabled,
			login_page: p.loginPage,
			consent_page: p.consentPage,
			resources: p.resources ? [...p.resources] : undefined,
		});
		const update: NeonAuthOAuthProviderConfigUpdate = body;
		if (p.mcp) {
			const mcp = patch("plugins.oauthProvider.mcp", current?.mcp, {
				resource: p.mcp.resource,
				dynamic_registration: p.mcp.dynamicRegistration,
				client_id_metadata_documents: p.mcp.clientIdMetadataDocuments,
			});
			if (mcp.changes.length) {
				update.mcp = {
					...current?.mcp,
					...mcp.body,
					resource: p.mcp.resource,
				};
				changes.push(...mcp.changes);
			}
		}
		add({ resource: "oauthProvider", body: update }, changes);
	}
}
