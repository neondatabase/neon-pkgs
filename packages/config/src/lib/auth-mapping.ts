import type {
	NeonAuthEmailAndPasswordConfigUpdate,
	NeonAuthMagicLinkConfigUpdate,
	NeonAuthOAuthProviderConfigUpdate,
	NeonAuthOrganizationConfigUpdate,
	NeonAuthPhoneNumberConfigUpdate,
	NeonAuthPluginConfigs,
} from "@neon/sdk";
import {
	type AuthMutation,
	type NeonAuthSettingsSnapshot,
	unknownSecret,
} from "./auth-settings.js";
import { ConfigValidationError, ErrorCode, PlatformError } from "./errors.js";
import type { AuthConfig } from "./types.js";

function defined<T extends object>(fields: T): Partial<T> {
	const result: Partial<T> = {};
	for (const key in fields) {
		if (fields[key] !== undefined) result[key] = fields[key];
	}
	return result;
}

function validMagicLinkMinutes(minutes: number): boolean {
	return Number.isInteger(minutes) && minutes >= 5 && minutes <= 1440;
}

export function authPluginsToSnapshot(
	plugins: NeonAuthPluginConfigs,
	desired?: AuthConfig,
): NeonAuthSettingsSnapshot {
	const result: NeonAuthSettingsSnapshot = {};
	if (plugins.allow_localhost !== undefined)
		result.allowLocalhost = plugins.allow_localhost;
	if (plugins.logs_export) result.logsExport = plugins.logs_export.enabled;

	const email = plugins.email_and_password;
	if (email) {
		result.emailAndPassword = {
			enabled: email.enabled,
			requireEmailVerification: email.require_email_verification,
			disableSignUp: email.disable_sign_up,
			revokeSessionsOnPasswordReset:
				email.revoke_sessions_on_password_reset,
		};
		result.emailVerification = {
			sendOnSignUp: email.send_verification_email_on_sign_up,
			sendOnSignIn: email.send_verification_email_on_sign_in,
			autoSignInAfterVerification: email.auto_sign_in_after_verification,
		};
		result.emailOTP = {
			overrideDefaultEmailVerification:
				email.email_verification_method === "otp",
		};
	}

	const magic = plugins.magic_link;
	if (magic) {
		if (!validMagicLinkMinutes(magic.expires_in)) {
			throw new PlatformError(
				ErrorCode.ServerError,
				"Neon returned an invalid auth.plugins.magicLink.expiresIn. Expected 5 to 1440 whole minutes.",
			);
		}
		result.magicLink = {
			enabled: magic.enabled,
			expiresIn: magic.expires_in * 60,
			disableSignUp: magic.disable_sign_up,
		};
	}
	const phone = plugins.phone_number;
	if (phone) {
		result.phoneNumber = defined({
			enabled: phone.enabled,
			expiresIn: phone.otp_expires_in,
		});
	}
	const org = plugins.organization;
	if (org) {
		result.organization = {
			enabled: org.enabled,
			organizationLimit: org.organization_limit,
			membershipLimit: org.membership_limit,
			creatorRole: org.creator_role,
			sendInvitationEmail: org.send_invitation_email,
		};
	}
	const oauth = plugins.oauth_provider;
	if (oauth) {
		result.oauthProvider = defined({
			enabled: oauth.enabled,
			loginPage: oauth.login_page,
			consentPage: oauth.consent_page,
			resources: oauth.resources?.map(({ identifier }) => identifier),
			resource: oauth.mcp?.resource,
			allowDynamicClientRegistration: oauth.mcp?.dynamic_registration,
			cimd: oauth.mcp?.client_id_metadata_documents,
		});
	}
	if (plugins.oauth_providers) {
		result.socialProviders = plugins.oauth_providers.map((provider) => ({
			id: provider.id,
			type: provider.type,
			...defined({
				clientId: provider.client_id,
				tenantId: provider.microsoft_tenant_id,
				teamId: provider.apple_team_id,
				keyId: provider.apple_key_id,
			}),
		}));
	}
	const server = plugins.email_provider;
	if (server?.type === "shared") result.emailProvider = { type: "shared" };
	if (server?.type === "standard") {
		result.emailProvider = {
			type: "standard",
			port: server.port,
			senderEmail: server.sender_email,
			senderName: server.sender_name,
		};
		const smtp = desired?.emailProvider;
		if (typeof smtp === "object") {
			result.smtpPasswordUnknown = unknownSecret(server.password);
			result.smtpDrift = (
				["host", "username", "password"] as const
			).filter(
				(field) =>
					!(field === "password" && result.smtpPasswordUnknown) &&
					server[field] !== smtp[field],
			);
		}
	}
	return result;
}

type PatchBody<K extends AuthMutation["resource"]> = Extract<
	AuthMutation,
	{ resource: K; body: unknown }
>["body"];

export function emailAndPasswordPatch({
	emailAndPassword,
	emailVerification,
	emailOTP,
}: PatchBody<"emailAndPassword">): NeonAuthEmailAndPasswordConfigUpdate {
	return defined<NeonAuthEmailAndPasswordConfigUpdate>({
		enabled: emailAndPassword?.enabled,
		require_email_verification: emailAndPassword?.requireEmailVerification,
		disable_sign_up: emailAndPassword?.disableSignUp,
		revoke_sessions_on_password_reset:
			emailAndPassword?.revokeSessionsOnPasswordReset,
		send_verification_email_on_sign_up: emailVerification?.sendOnSignUp,
		send_verification_email_on_sign_in: emailVerification?.sendOnSignIn,
		auto_sign_in_after_verification:
			emailVerification?.autoSignInAfterVerification,
		email_verification_method:
			emailOTP === undefined
				? undefined
				: emailOTP.overrideDefaultEmailVerification
					? "otp"
					: "link",
	});
}

export function magicLinkPatch(
	body: PatchBody<"magicLink">,
): NeonAuthMagicLinkConfigUpdate {
	const minutes =
		body.expiresIn === undefined ? undefined : body.expiresIn / 60;
	if (minutes !== undefined && !validMagicLinkMinutes(minutes)) {
		throw new ConfigValidationError([
			"auth.plugins.magicLink.expiresIn must be 300 to 86400 seconds in multiples of 60.",
		]);
	}
	return defined({
		enabled: body.enabled,
		expires_in: minutes,
		disable_sign_up: body.disableSignUp,
	});
}

export function phoneNumberPatch(
	body: PatchBody<"phoneNumber">,
): NeonAuthPhoneNumberConfigUpdate {
	return defined({ enabled: body.enabled, otp_expires_in: body.expiresIn });
}

export function organizationPatch(
	body: PatchBody<"organization">,
): NeonAuthOrganizationConfigUpdate {
	return defined({
		enabled: body.enabled,
		organization_limit: body.organizationLimit,
		membership_limit: body.membershipLimit,
		creator_role: body.creatorRole,
		send_invitation_email: body.sendInvitationEmail,
	});
}

export function oauthProviderPatch(
	body: PatchBody<"oauthProvider">,
): NeonAuthOAuthProviderConfigUpdate {
	const patch: NeonAuthOAuthProviderConfigUpdate = defined({
		enabled: body.enabled,
		login_page: body.loginPage,
		consent_page: body.consentPage,
		resources: body.resources?.map((identifier) => ({ identifier })),
	});
	if (body.resource !== undefined) {
		patch.mcp = {
			resource: body.resource,
			...defined({
				dynamic_registration: body.allowDynamicClientRegistration,
				client_id_metadata_documents: body.cimd,
			}),
		};
	}
	return patch;
}
