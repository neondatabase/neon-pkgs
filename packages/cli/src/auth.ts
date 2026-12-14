import { createReadStream } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import open from "open";
import * as client from "openid-client";
import { sendError } from "./analytics.js";
import {
	AUTH_TIMEOUT_MINUTES,
	authAudience,
	formatWait,
	signInGuidance,
	signInStartedMessage,
} from "./auth_context.js";
import { matchErrorCode } from "./errors.js";
import { log } from "./log.js";
import type { ExtendedTokenSet } from "./types.js";
import { extendTokenSet } from "./utils/auth.js";
import { getCliName } from "./utils/cli_name.js";

// oauth server timeouts
const SERVER_TIMEOUT = 10_000;
// where to wait for incoming redirect request from oauth server to arrive
const REDIRECT_URI = (port: number) => `http://127.0.0.1:${port}/callback`;
// These scopes cannot be cancelled, they are always needed.
const ALWAYS_PRESENT_SCOPES = ["openid", "offline", "offline_access"] as const;

export const NEONCTL_SCOPES = [
	...ALWAYS_PRESENT_SCOPES,
	"urn:neoncloud:projects:create",
	"urn:neoncloud:projects:read",
	"urn:neoncloud:projects:update",
	"urn:neoncloud:projects:delete",
	"urn:neoncloud:orgs:create",
	"urn:neoncloud:orgs:read",
	"urn:neoncloud:orgs:update",
	"urn:neoncloud:orgs:delete",
	"urn:neoncloud:orgs:permission",
] as const;

export const defaultClientID = "neonctl";

export type AuthProps = {
	oauthHost: string;
	clientId: string;
	allowUnsafeTls?: boolean;
};

/** The profile the sign-in writes to, so the printed alternatives name it, and how long it waits. */
export type SignInTarget = {
	profile: string;
	explicitProfile: boolean;
	timeoutSeconds?: number;
};

export class SignInTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SignInTimeoutError";
	}
}

/** `terminal` is a dead grant. A network failure is not. */
export class AuthRefreshError extends Error {
	readonly terminal: boolean;
	readonly oauthError: string | undefined;
	readonly cause: unknown;

	constructor(
		message: string,
		options: { terminal: boolean; oauthError?: string; cause?: unknown },
	) {
		super(message);
		this.name = "AuthRefreshError";
		this.terminal = options.terminal;
		this.oauthError = options.oauthError;
		this.cause = options.cause;
	}
}

const DEAD_GRANT_ERRORS = new Set([
	"invalid_grant",
	"token_inactive",
	"invalid_token",
]);

export const classifyRefreshFailure = (err: unknown): AuthRefreshError => {
	const rejection = oauthRejection(err);
	if (rejection) {
		return new AuthRefreshError(
			`The Neon authorization server rejected the stored session: ${rejection.error}${
				rejection.description ? `: ${rejection.description}` : ""
			}`,
			{
				terminal: DEAD_GRANT_ERRORS.has(rejection.error),
				oauthError: rejection.error,
				cause: err,
			},
		);
	}

	return new AuthRefreshError(
		`Could not reach the Neon authorization server to refresh the stored session: ${
			err instanceof Error ? err.message : String(err)
		}`,
		{ terminal: false, cause: err },
	);
};

const signInError = (err: unknown): Error => {
	const rejection = oauthRejection(err);
	const reason = rejection
		? `The Neon authorization server rejected the sign-in: ${rejection.error}${
				rejection.description ? `: ${rejection.description}` : ""
			}`
		: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`;
	return new Error(
		`${reason.replace(/\.?$/, ".")} Run the command again to sign in.`,
	);
};

const oauthRejection = (
	err: unknown,
): { error: string; description?: string } | null => {
	if (
		err instanceof client.ResponseBodyError ||
		err instanceof client.AuthorizationResponseError
	) {
		return {
			error: err.error,
			...(err.error_description
				? { description: err.error_description }
				: {}),
		};
	}

	if (err instanceof client.WWWAuthenticateChallengeError) {
		const challenge = err.cause.find(({ parameters }) => parameters.error);
		const error = challenge?.parameters.error;
		if (typeof error !== "string") return null;
		const description = challenge?.parameters.error_description;
		return {
			error,
			...(typeof description === "string" ? { description } : {}),
		};
	}

	return null;
};

const isLoopbackHostname = (hostname: string): boolean =>
	hostname === "127.0.0.1" ||
	hostname === "localhost" ||
	hostname === "::1" ||
	hostname === "[::1]";

/** Remote HTTP would send the refresh token in the clear. Loopback is for local test servers. */
const oauthExecute = (
	oauthHost: string,
	allowUnsafeTls?: boolean,
): (typeof client.allowInsecureRequests)[] | undefined => {
	if (allowUnsafeTls === true) {
		return [client.allowInsecureRequests];
	}
	try {
		const url = new URL(oauthHost);
		if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) {
			return [client.allowInsecureRequests];
		}
	} catch {
		return undefined;
	}
	return undefined;
};

const isSafeOAuthUrl = (value: string): boolean => {
	try {
		const url = new URL(value);
		if (url.protocol === "https:") return true;
		return url.protocol === "http:" && isLoopbackHostname(url.hostname);
	} catch {
		return false;
	}
};

const assertSafeOAuthEndpoints = (
	configuration: client.Configuration,
	allowUnsafeTls?: boolean,
): void => {
	if (allowUnsafeTls === true) return;
	const metadata = configuration.serverMetadata();
	for (const endpoint of [
		metadata.token_endpoint,
		metadata.revocation_endpoint,
		metadata.authorization_endpoint,
		metadata.jwks_uri,
	]) {
		if (typeof endpoint !== "string" || endpoint === "") continue;
		if (!isSafeOAuthUrl(endpoint)) {
			throw new AuthRefreshError(
				`The authorization server advertised ${endpoint}, which is not HTTPS or loopback HTTP.`,
				{ terminal: false },
			);
		}
	}
};

const discover = async ({ oauthHost, clientId, allowUnsafeTls }: AuthProps) => {
	const configuration = await client.discovery(
		new URL(oauthHost),
		clientId,
		{ token_endpoint_auth_method: "none" },
		client.None(),
		{
			timeout: SERVER_TIMEOUT,
			execute: oauthExecute(oauthHost, allowUnsafeTls),
		},
	);
	assertSafeOAuthEndpoints(configuration, allowUnsafeTls);
	return configuration;
};

export const refreshToken = async (
	{ oauthHost, clientId, allowUnsafeTls }: AuthProps,
	tokenSet: Pick<ExtendedTokenSet, "refresh_token">,
) => {
	const refresh = tokenSet.refresh_token;
	if (typeof refresh !== "string" || refresh === "") {
		throw new AuthRefreshError(
			"The stored credentials hold no refresh token.",
			{ terminal: true },
		);
	}

	log.debug("Discovering oauth server");
	const configuration = await discover({
		oauthHost,
		clientId,
		allowUnsafeTls,
	});

	return await client.refreshTokenGrant(configuration, refresh);
};

/**
 * Invalidate a refresh token at the authorization server (RFC 7009).
 *
 * Best-effort by design, and it returns a boolean rather than throwing: the usual reason to
 * revoke is that a profile is being removed, and a revoke that fails — offline, token
 * already dead, server unreachable — must not leave the local entry stranded. Deleting the
 * file alone would only stop *us* using the token; this stops anyone.
 */
export const revokeToken = async (
	{ oauthHost, clientId, allowUnsafeTls }: AuthProps,
	tokenSet: ExtendedTokenSet,
): Promise<boolean> => {
	const token = tokenSet.refresh_token;
	if (typeof token !== "string" || token === "") return false;
	try {
		const configuration = await discover({
			oauthHost,
			clientId,
			allowUnsafeTls,
		});
		await client.tokenRevocation(configuration, token, {
			token_type_hint: "refresh_token",
		});
		return true;
	} catch (err) {
		log.debug(
			"Token revocation failed: %s",
			err instanceof Error ? err.message : String(err),
		);
		return false;
	}
};

export const auth = async (
	{ oauthHost, clientId, allowUnsafeTls }: AuthProps,
	target: SignInTarget = { profile: "DEFAULT", explicitProfile: false },
) => {
	const timeoutSeconds = target.timeoutSeconds ?? AUTH_TIMEOUT_MINUTES * 60;
	const guidance = {
		cli: getCliName(),
		profile: target.profile,
		explicitProfile: target.explicitProfile,
		// Callers refuse CI before a sign-in starts, so one that runs there was allowed.
		audience: authAudience({ forceAuth: true }),
	};
	log.debug("Discovering oauth server");
	const configuration = await discover({
		oauthHost,
		clientId,
		allowUnsafeTls,
	});

	//
	// Start HTTP server and wait till /callback is hit
	//
	log.debug("Starting HTTP Server for callback");
	const server = createServer();
	server.listen(0, "127.0.0.1", function (this: typeof server) {
		log.debug(`Listening on port ${(this.address() as AddressInfo).port}`);
	});
	await new Promise((resolve) => server.once("listening", resolve));
	const listen_port = (server.address() as AddressInfo).port;

	// https://datatracker.ietf.org/doc/html/rfc6819#section-4.4.1.8
	const state = client.randomState();

	// we store the code_verifier in memory
	const codeVerifier = client.randomPKCECodeVerifier();

	const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);

	return new Promise<ExtendedTokenSet>((resolve, reject) => {
		// A code is accepted once, and RFC 6749 4.1.2 lets the server revoke the tokens it issued
		// when the code is reused. A repeated callback must share that exchange, not redo it.
		let exchange: Promise<client.TokenEndpointResponse> | undefined;

		const timer = setTimeout(() => {
			// An approval that arrived in time is still being exchanged and settles on its own.
			if (exchange !== undefined) return;
			// `neon init` keeps running after a timeout, and a listening server would hold it open.
			server.close();
			reject(
				new SignInTimeoutError(
					`Authentication timed out after ${formatWait(timeoutSeconds)}.\n${signInGuidance(
						{ ...guidance, offerClaimable: false },
					)}`,
				),
			);
		}, timeoutSeconds * 1000);

		const onRequest = async (
			request: IncomingMessage,
			response: ServerResponse,
		) => {
			//
			// Wait for callback and follow oauth flow.
			//
			const callbackUrl = request.url?.startsWith("/callback")
				? new URL(request.url, `http://127.0.0.1:${listen_port}`)
				: undefined;
			if (callbackUrl?.pathname !== "/callback") {
				response.writeHead(404);
				response.end();
				return;
			}

			// process the CORS preflight OPTIONS request
			if (request.method === "OPTIONS") {
				response.writeHead(200, {
					"Access-Control-Allow-Origin": "*",
					"Access-Control-Allow-Methods": "GET, POST",
					"Access-Control-Allow-Headers": "Content-Type",
				});
				response.end();
				return;
			}

			if (
				!callbackUrl.searchParams.has("code") &&
				!callbackUrl.searchParams.has("error")
			) {
				response.writeHead(400);
				response.end();
				return;
			}

			log.debug(`Callback received: ${request.url}`);
			exchange ??= client.authorizationCodeGrant(
				configuration,
				callbackUrl,
				{
					pkceCodeVerifier: codeVerifier,
					expectedState: state,
				},
			);
			let tokenSet: client.TokenEndpointResponse;
			try {
				tokenSet = await exchange;
			} catch (err) {
				response.writeHead(400, {
					"Content-Type": "text/plain; charset=utf-8",
				});
				response.end(
					"Sign-in failed. Return to the terminal for details.\n",
				);
				clearTimeout(timer);
				reject(signInError(err));
				server.close();
				return;
			}

			response.writeHead(200, { "Content-Type": "text/html" });
			createReadStream(
				join(
					fileURLToPath(new URL(".", import.meta.url)),
					"./callback.html",
				),
			).pipe(response);

			clearTimeout(timer);
			const exp = new Date();
			exp.setSeconds(exp.getSeconds() + (tokenSet.expires_in ?? 0));
			resolve(extendTokenSet(tokenSet));
			server.close();
		};

		server.on("request", (req, res) => {
			void onRequest(req, res);
		});

		//
		// Open browser to let user authenticate
		//
		const scopes =
			clientId == defaultClientID
				? NEONCTL_SCOPES
				: ALWAYS_PRESENT_SCOPES;

		const authUrl = client.buildAuthorizationUrl(configuration, {
			scope: scopes.join(" "),
			state,
			code_challenge: codeChallenge,
			code_challenge_method: "S256",
			redirect_uri: REDIRECT_URI(listen_port),
		});

		log.info(
			signInStartedMessage({
				...guidance,
				authUrl: authUrl.href,
				timeoutSeconds,
			}),
		);

		const onBrowserFailure = (err: Error) => {
			const msg = `Failed to open web browser: ${err.message}. Open this URL in a browser on this machine to finish signing in (waiting up to ${formatWait(timeoutSeconds)}):`;
			sendError(err, matchErrorCode(msg));
			log.warning(`${msg}\n${authUrl.href}`);
		};
		// `open()` resolves once the launcher is spawned; a missing launcher (`xdg-open` on headless
		// Linux) then emits "error" on the child, which crashes the process and the callback server
		// if unheard. Node emits it on process.nextTick, so this listener is in time only because
		// `open()` runs after an await.
		open(authUrl.href).then(
			(child) => child.once("error", onBrowserFailure),
			(err: unknown) =>
				onBrowserFailure(
					err instanceof Error ? err : new Error(String(err)),
				),
		);
	});
};
