import { isNeonApiError } from "../api.js";
import { defaultClientID } from "../auth.js";
import { recoverFrom401 } from "../auth_recovery.js";
import { ensureAuth } from "../commands/auth.js";
import { type LinkProps, type LinkResult, runLink } from "../commands/link.js";
import { defaultDir } from "../config.js";

export type InitLinkProps = LinkProps & {
	configDir?: string;
	profile?: string;
	oauthHost?: string;
	clientId?: string;
	forceAuth?: boolean;
	allowUnsafeTls?: boolean;
	unattendedSignIn?: boolean;
	signInTimeoutSeconds?: number;
};

export type InitLinkInputs = Pick<
	InitLinkProps,
	"orgId" | "projectId" | "projectName" | "regionId" | "branch"
>;

export type RunLink = (props: InitLinkProps) => Promise<LinkResult | undefined>;

const isUnauthorized = (error: unknown): boolean =>
	isNeonApiError(error) && error.status === 401;

const authenticationFailed = (): Error => new Error("Authentication failed.");

const linkAuthProps = (props: InitLinkProps) => ({
	...props,
	_: ["link"],
	configDir: props.configDir ?? defaultDir,
	oauthHost:
		props.oauthHost ??
		process.env.NEON_OAUTH_HOST ??
		"https://oauth2.neon.tech",
	clientId: props.clientId ?? defaultClientID,
	help: false,
});

/** Sign in the way the link step would, without linking, so a failed sign-in can be told apart from a failed link. */
export const signInForLink = async (props: InitLinkProps): Promise<void> => {
	await ensureAuth(linkAuthProps(props));
};

export const runAuthenticatedLink: RunLink = async (props) => {
	const authenticated = linkAuthProps(props);
	await ensureAuth(authenticated);

	try {
		return await runLink(authenticated);
	} catch (error) {
		if (!isUnauthorized(error)) {
			throw error;
		}
		if (!(await recoverFrom401(true))) {
			throw authenticationFailed();
		}
	}

	await ensureAuth(authenticated);
	try {
		return await runLink(authenticated);
	} catch (error) {
		if (!isUnauthorized(error)) {
			throw error;
		}
		await recoverFrom401(false);
		throw authenticationFailed();
	}
};
