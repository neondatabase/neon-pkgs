import { describe, expect, it } from "vitest";
import {
	authPluginsToSnapshot,
	emailAndPasswordPatch,
	magicLinkPatch,
	oauthProviderPatch,
	organizationPatch,
	phoneNumberPatch,
} from "./auth-mapping.js";

describe("Neon Auth API mapping", () => {
	it.each([
		5, 10, 1440,
	])("round-trips a %i-minute magic link in seconds", (minutes) => {
		const magic_link = {
			enabled: true,
			expires_in: minutes,
			disable_sign_up: false,
		};
		const { magicLink } = authPluginsToSnapshot({ magic_link });
		expect(magicLink).toStrictEqual({
			enabled: true,
			expiresIn: minutes * 60,
			disableSignUp: false,
		});
		expect(magicLinkPatch({ expiresIn: minutes * 60 })).toStrictEqual({
			expires_in: minutes,
		});
	});

	it.each([
		240,
		301,
		599.9,
		86460,
		Number.NaN,
	])("rejects %s seconds instead of rounding", (expiresIn) => {
		expect(() => magicLinkPatch({ expiresIn })).toThrow(
			"magicLink.expiresIn",
		);
	});

	it.each([
		4, 5.5, 1441,
	])("rejects an invalid server expiry of %s minutes", (expires_in) => {
		expect(() =>
			authPluginsToSnapshot({
				magic_link: {
					enabled: true,
					expires_in,
					disable_sign_up: false,
				},
			}),
		).toThrow("magicLink.expiresIn");
	});

	it("leaves phone OTPs in seconds and omits unmanaged settings", () => {
		expect(
			authPluginsToSnapshot({
				phone_number: { enabled: true, otp_expires_in: 91 },
			}).phoneNumber,
		).toStrictEqual({ enabled: true, expiresIn: 91 });
		expect(phoneNumberPatch({ expiresIn: 91 })).toStrictEqual({
			otp_expires_in: 91,
		});
		expect(magicLinkPatch({ disableSignUp: false })).toStrictEqual({
			disable_sign_up: false,
		});
		expect(
			organizationPatch({
				membershipLimit: 5,
				sendInvitationEmail: false,
			}),
		).toStrictEqual({ membership_limit: 5, send_invitation_email: false });
	});

	it.each([
		"link",
		"otp",
	] as const)("splits the %s verification settings and patches only changes", (method) => {
		const emailOTP = { overrideDefaultEmailVerification: method === "otp" };
		const snapshot = authPluginsToSnapshot({
			email_and_password: {
				enabled: true,
				require_email_verification: true,
				disable_sign_up: false,
				revoke_sessions_on_password_reset: true,
				send_verification_email_on_sign_up: true,
				send_verification_email_on_sign_in: false,
				auto_sign_in_after_verification: false,
				email_verification_method: method,
			},
		});
		expect(snapshot.emailAndPassword).toStrictEqual({
			enabled: true,
			requireEmailVerification: true,
			disableSignUp: false,
			revokeSessionsOnPasswordReset: true,
		});
		expect(snapshot.emailVerification).toStrictEqual({
			sendOnSignUp: true,
			sendOnSignIn: false,
			autoSignInAfterVerification: false,
		});
		expect(snapshot.emailOTP).toStrictEqual(emailOTP);
		expect(
			emailAndPasswordPatch({
				emailAndPassword: { requireEmailVerification: false },
				emailVerification: { sendOnSignIn: true },
				emailOTP,
			}),
		).toStrictEqual({
			require_email_verification: false,
			send_verification_email_on_sign_in: true,
			email_verification_method: method,
		});
		expect(
			emailAndPasswordPatch({
				emailVerification: { sendOnSignUp: false },
			}),
		).toStrictEqual({ send_verification_email_on_sign_up: false });
	});

	it("maps OAuth resources and sends the merged MCP flags only with a resource", () => {
		const resource = "https://example.org/mcp";
		const identifier = "https://example.org/api";
		const mcp = {
			resource,
			dynamic_registration: false,
			client_id_metadata_documents: true,
		};
		const { oauthProvider } = authPluginsToSnapshot({
			oauth_provider: {
				enabled: true,
				login_page: "/login",
				consent_page: "/consent",
				resources: [{ identifier }],
				mcp,
			},
		});
		expect(oauthProvider).toStrictEqual({
			enabled: true,
			loginPage: "/login",
			consentPage: "/consent",
			resources: [identifier],
			resource,
			allowDynamicClientRegistration: false,
			cimd: true,
		});
		expect(
			oauthProviderPatch({
				resource,
				allowDynamicClientRegistration: false,
				cimd: true,
				resources: [identifier],
			}),
		).toStrictEqual({ mcp, resources: [{ identifier }] });
		expect(oauthProviderPatch({ resources: [], cimd: true })).toStrictEqual(
			{ resources: [] },
		);
		expect(oauthProviderPatch({ loginPage: "/login" })).toStrictEqual({
			login_page: "/login",
		});
	});

	it.each([
		{ password: "", unknown: true, drift: ["username"] },
		{
			password: crypto.randomUUID(),
			unknown: false,
			drift: ["username", "password"],
		},
	])("keeps provider credentials out of snapshots (unknown password: $unknown)", ({
		password,
		unknown,
		drift,
	}) => {
		const host = `smtp-${crypto.randomUUID()}.example.org`;
		const username = crypto.randomUUID();
		const desiredUsername = crypto.randomUUID();
		const clientSecret = crypto.randomUUID();
		const desiredPassword = crypto.randomUUID();
		const snapshot = authPluginsToSnapshot(
			{
				email_provider: {
					type: "standard",
					host,
					username,
					password,
					port: 587,
					sender_name: "Example",
					sender_email: "mail@example.org",
				},
				oauth_providers: [
					{
						type: "standard",
						id: "github",
						client_id: "public-id",
						client_secret: clientSecret,
					},
				],
			},
			{
				emailProvider: {
					host,
					username: desiredUsername,
					password: desiredPassword,
					port: 587,
					senderName: "Example",
					senderEmail: "mail@example.org",
				},
			},
		);
		expect(snapshot.smtpPasswordUnknown).toBe(unknown);
		expect(snapshot.smtpDrift).toEqual(drift);
		expect(snapshot.emailProvider).toStrictEqual({
			type: "standard",
			port: 587,
			senderName: "Example",
			senderEmail: "mail@example.org",
		});
		expect(snapshot.socialProviders).toEqual([
			{ id: "github", type: "standard", clientId: "public-id" },
		]);
		for (const secret of [
			host,
			username,
			desiredUsername,
			password,
			desiredPassword,
			clientSecret,
		]) {
			if (secret)
				expect(JSON.stringify(snapshot).includes(secret)).toBe(false);
		}
	});
});
