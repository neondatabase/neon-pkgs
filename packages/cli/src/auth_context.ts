import type { CredentialLocation } from "@neon-internals/cli-core/credentials";
import {
	getCliAgent,
	hasTerminal,
	isAgentContext,
	isCi,
	type RemoteSession,
	remoteSession,
} from "./env.js";

/**
 * The 401 handler runs outside yargs and cannot reconstruct the authentication
 * source or selected profile.
 */
export type AuthSource =
	| "api-key"
	| "profile-api-key"
	| "stored-credentials"
	| "claimable";

export type AuthContext = {
	source: AuthSource;
	/** Where an `api-key` source came from: the `--api-key` flag or `NEON_API_KEY`. */
	apiKeyFrom?: "flag" | "env";
	configDir: string;
	/** The selected profile, when one was resolved. */
	profile?: string;
	storage?: "file" | "keyring";
	credentialsPath?: string;
	accessToken?: string;
	refreshed?: boolean;
	oauthHost?: string;
	clientId?: string;
	/** The linked project a `claimable` source authenticates as. */
	claimableProject?: { id: string; expiresAt: string };
};

export const locationFromContext = (
	context: AuthContext,
): CredentialLocation | null => {
	if (context.profile === undefined) return null;
	if (context.storage === "keyring") {
		return { profile: context.profile, storage: "keyring" };
	}
	if (context.credentialsPath === undefined) return null;
	return {
		profile: context.profile,
		storage: "file",
		path: context.credentialsPath,
	};
};

let current: AuthContext | null = null;

/**
 * Refresh tokens the authorization server refused during this process. A 401 retry and `neon
 * init`'s second authentication would otherwise present the same dead token again.
 */
const rejectedRefreshTokens = new Set<string>();

export const setAuthContext = (context: AuthContext): void => {
	current = context;
};

export const getAuthContext = (): AuthContext | null => current;

export const rememberRejectedRefreshToken = (token: string): void => {
	rejectedRefreshTokens.add(token);
};

export const refreshTokenWasRejected = (token: unknown): boolean =>
	typeof token === "string" && rejectedRefreshTokens.has(token);

/** Reset between tests, so one case cannot observe another's authentication. */
export const clearAuthContext = (): void => {
	current = null;
	rejectedRefreshTokens.clear();
};

// Long enough for a person to finish a sign-in that a coding agent relayed to them.
export const AUTH_TIMEOUT_MINUTES = 10;

/**
 * `neon init -y` waits this long for a sign-in it started on its own, then finishes signed out.
 * Agent harnesses kill long commands (Claude Code's Bash tool at 2 minutes by default), and a
 * killed init never writes neon.ts or prints its next steps.
 */
export const UNATTENDED_SIGN_IN_SECONDS = 90;

export const formatWait = (seconds: number): string =>
	seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`;

/** Personal keys reach every organization the user belongs to, so this page fits any linked org. */
export const API_KEYS_CONSOLE_URL =
	"https://console.neon.tech/app/settings/api-keys";

/** `--api-key -` refuses a terminal on stdin, so the key is piped in. */
export const saveKeyCommand = (cli: string, profile: string): string =>
	`echo "$KEY" | ${cli} profile create ${profile} --api-key -`;

/** Who has to finish an authentication, which decides what the CLI tells them. */
export type AuthAudience =
	| { kind: "ci" }
	| { kind: "remote"; session: RemoteSession; agent: boolean }
	/** A coding agent marker, or no stdio terminal a person could be watching. */
	| { kind: "agent" }
	| { kind: "terminal" };

type EnvironmentInput = {
	env?: NodeJS.Dict<string>;
	terminal?: boolean;
	platform?: NodeJS.Platform;
};

/** `forceAuth` is the hidden `--force-auth`, which allows browser sign-in in CI. */
export const authAudience = (
	input: EnvironmentInput & { forceAuth?: boolean } = {},
): AuthAudience => {
	const env = input.env ?? process.env;
	if (input.forceAuth !== true && isCi(env)) return { kind: "ci" };
	const agent = isAgentContext(env, input.terminal ?? hasTerminal());
	const session = remoteSession(env, input.platform);
	if (session !== undefined) return { kind: "remote", session, agent };
	return agent ? { kind: "agent" } : { kind: "terminal" };
};

/**
 * `neon init -y` starts a browser sign-in only for a known coding agent on this machine outside
 * CI. A terminal alone keeps `-y` from opening a browser, so setup scripts run from a terminal
 * still finish without waiting for one.
 */
export const canSignInUnattended = (input: EnvironmentInput = {}): boolean => {
	const env = input.env ?? process.env;
	return (
		!isCi(env) &&
		remoteSession(env, input.platform) === undefined &&
		getCliAgent(env) !== undefined
	);
};

/** A profile chosen with --profile or NEON_PROFILE gets the key saved on it: --profile outranks NEON_API_KEY, and NEON_API_KEY would displace NEON_PROFILE. */
export const ciKeyGuidance = (
	cli: string,
	profile: string,
	explicitProfile: boolean,
	saveKey = saveKeyCommand(cli, profile),
): string =>
	explicitProfile
		? `Save an API key from ${API_KEYS_CONSOLE_URL} to this profile: \`${saveKey}\``
		: `Set NEON_API_KEY to an API key from ${API_KEYS_CONSOLE_URL}.`;

type GuidanceInput = {
	cli: string;
	profile: string;
	/** True when --profile or NEON_PROFILE chose the profile, so commands must name it. */
	explicitProfile: boolean;
	audience: AuthAudience;
	/** Replace the default commands: init carries --config-dir, and rotate-key signs in with --mint. */
	commands?: { signIn?: string; saveKey?: string };
};

const NO_CHAT = "Never paste a key into chat.";

const sessionSentence = (session: RemoteSession): string =>
	session === "ssh"
		? "This is an SSH session."
		: "This Linux session has no display.";

const saveKey = (input: GuidanceInput): string =>
	input.commands?.saveKey ?? saveKeyCommand(input.cli, input.profile);

const signIn = (input: GuidanceInput): string =>
	input.commands?.signIn ??
	`${input.cli} login${input.explicitProfile ? ` --profile ${input.profile}` : ""}`;

/** How to authenticate with an API key instead of the browser, as one sentence. */
const apiKeyAlternative = (input: GuidanceInput): string => {
	const store = input.explicitProfile
		? `save it: \`${saveKey(input)}\``
		: `set NEON_API_KEY or save it: \`${saveKey(input)}\``;
	switch (input.audience.kind) {
		case "ci":
			return ciKeyGuidance(
				input.cli,
				input.profile,
				input.explicitProfile,
				saveKey(input),
			);
		case "agent":
			return `the user creates one at ${API_KEYS_CONSOLE_URL}, then ${
				input.explicitProfile
					? "saves it"
					: "sets NEON_API_KEY where this command runs, or saves it"
			} in their own terminal: \`${saveKey(input)}\`. ${NO_CHAT}`;
		case "remote":
			return `create one in any browser at ${API_KEYS_CONSOLE_URL}, then ${
				input.explicitProfile
					? store
					: `set NEON_API_KEY in this environment (as a secret in a cloud sandbox) or save it: \`${saveKey(input)}\``
			}.${input.audience.agent ? ` ${NO_CHAT}` : ""}`;
		case "terminal":
			return `create one at ${API_KEYS_CONSOLE_URL}, then ${store}`;
	}
};

/**
 * The ways to authenticate when the CLI has no usable credential, one per line. Claimable
 * Neon makes a separate, temporary project, so callers pass `claimCreate` only when nothing
 * was ever stored (an expired session means the user has an account) and the directory isn't
 * linked to a project.
 */
export const signInGuidance = (
	input: GuidanceInput & {
		/** The `claim create` command to offer; omitted leaves Claimable Neon out. */
		claimCreate?: string;
	},
): string => {
	const { audience } = input;
	const lines = ((): string[] => {
		switch (audience.kind) {
			case "ci":
				return [apiKeyAlternative(input)];
			case "agent":
				return [
					`Sign in with a browser on this machine: \`${signIn(input)}\` prints an Auth Url and waits up to ${AUTH_TIMEOUT_MINUTES} minutes. A coding agent runs it in the background and gives the user the URL.`,
					`Or use an API key: ${apiKeyAlternative(input)}`,
				];
			case "remote":
				return [
					`${sessionSentence(audience.session)} Use an API key: ${apiKeyAlternative(input)}`,
					`Or sign in with a browser on this machine: \`${signIn(input)}\` (from another machine, only through a forwarded port)`,
				];
			case "terminal":
				return [
					`Sign in with a browser on this machine: \`${signIn(input)}\``,
					`Or use an API key: ${apiKeyAlternative(input)}`,
				];
		}
	})();
	return [
		...lines,
		...(input.claimCreate !== undefined
			? [
					`Or create a temporary project without an account: \`${input.claimCreate}\` (it expires in 72 hours unless claimed)`,
				]
			: []),
	].join("\n");
};

/** Printed when a browser sign-in starts and waits for the callback. */
export const signInStartedMessage = (
	input: GuidanceInput & { authUrl: string; timeoutSeconds: number },
): string => {
	const { audience } = input;
	const waiting = `Waiting up to ${formatWait(input.timeoutSeconds)}.`;
	const head = ((): string[] => {
		switch (audience.kind) {
			case "remote":
				return [
					`${sessionSentence(audience.session)} The sign-in redirects to 127.0.0.1 on this machine, so it finishes only in a browser here or through a forwarded port. ${waiting}`,
					`Auth Url: ${input.authUrl}`,
				];
			case "agent":
				return [
					`Finish signing in to Neon in a browser on this machine. ${waiting}`,
					`Auth Url: ${input.authUrl}`,
					"Coding agent: keep this command running and give the user the Auth Url. Sign-in completes when they approve it in a browser on this machine.",
				];
			case "ci":
			case "terminal":
				return [
					`Finish signing in to Neon in your browser. ${waiting}`,
					`Auth Url: ${input.authUrl}`,
				];
		}
	})();
	const stop =
		audience.kind === "agent" ||
		(audience.kind === "remote" && audience.agent)
			? "stop this command first"
			: "press Ctrl+C to stop this sign-in";
	return [
		...head,
		"",
		`Other ways to authenticate (${stop}):`,
		`  API key: ${apiKeyAlternative(input)}`,
	].join("\n");
};

/**
 * What to tell the user when the API rejects their credential, naming the profile and file
 * when one is involved so they know which of several accounts failed and what to re-run.
 */
export const authFailureMessage = (
	context: AuthContext | null,
	audience: AuthAudience = authAudience(),
): string => {
	const profile = context?.profile ?? "the selected profile";
	const where =
		context?.storage === "keyring"
			? " (OS keyring)"
			: context?.credentialsPath !== undefined
				? ` (${context.credentialsPath})`
				: "";

	if (context?.source === "profile-api-key") {
		// Not `rotate-key`: a rejected key cannot authenticate to mint its own replacement.
		return `Authentication failed: the Neon API rejected profile "${profile}"'s API key${where}. Save a valid key with \`${saveKeyCommand("neon", profile)}\`, or sign in with a browser on this machine to mint one with \`neon profile create ${profile} --mint\`.`;
	}

	if (context?.source === "claimable") {
		return `Authentication failed: Claimable Neon rejected the linked project's short-lived access token${where}. Retry the command to exchange the saved identity assertion again; if it still fails, run \`neon claim status\`.`;
	}

	if (context?.source === "stored-credentials") {
		return `Authentication failed: the Neon API rejected profile "${profile}"'s stored session${where}.\n${signInGuidance(
			{
				cli: "neon",
				profile,
				explicitProfile: true,
				audience,
			},
		)}`;
	}

	if (context?.apiKeyFrom === "env") {
		return "Authentication failed: the Neon API rejected NEON_API_KEY. It takes precedence over a saved sign-in, so unset it to use that session, or set a valid key.";
	}
	if (context?.apiKeyFrom === "flag") {
		return "Authentication failed: the Neon API rejected the key passed with --api-key. Pass a valid key, or drop --api-key to use a saved sign-in.";
	}
	return "Authentication failed: the Neon API rejected the API key. Check --api-key or NEON_API_KEY.";
};
