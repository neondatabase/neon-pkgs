import { credentialInputs } from "@neon-internals/cli-core/auth_selection";
import { OAUTH } from "@neon-internals/cli-core/credentials";
import { DEFAULT_PROFILE } from "@neon-internals/cli-core/profiles";
import { Analytics, type TrackParams } from "@segment/analytics-node";
import { getOrCreateAnonymousId } from "./anonymous_id.js";
import {
	getApiClient,
	isNeonApiError,
	UnreadableResponseError,
} from "./api.js";
import { type AuthContext, getAuthContext } from "./auth_context.js";
import { credentialsPath } from "./config.js";
import { isCurrentBranchProbe, isProfileCommand } from "./context.js";
import { storeFor } from "./credential_io.js";
import {
	getCliAgent,
	getCliReferrer,
	getGithubEnvVars,
	getTty,
	isCi,
} from "./env.js";
import { type ErrorCode, isUnexpectedError } from "./errors.js";
import { log } from "./log.js";
import pkg from "./pkg.js";
import type { SkillsTelemetry } from "./skills/freshness.js";

const WRITE_KEY = "3SQXn5ejjXWLEJ8xU2PRYhAotLtTaeeV";

/**
 * Raw-argv fallback for the offline `--current-branch` probe. The init
 * middleware runs before validation, where the parsed `currentBranch` flag may
 * not be populated yet, so we also scan `process.argv` directly to be safe.
 */
const hasCurrentBranchArgv = (): boolean =>
	process.argv.includes("--current-branch");

const ANONYMOUS = "anonymous";

export type AnalyticsIdentity = { userId: string; anonymousId?: string };

/**
 * The identity to send an event under. A run nothing identified (an empty `userId`, which
 * Segment would forward as-is) is the shared `"anonymous"` user, as it always was, so existing
 * queries on it keep working. The stored anonymous id goes with every event, signed in or not,
 * so the signed-out events of an installation can be joined to its account once a user is known.
 *
 * Exported for tests.
 */
export const analyticsIdentity = (
	userId: string | undefined,
	anonymousId: string | undefined,
): AnalyticsIdentity => ({
	userId: userId || ANONYMOUS,
	...(anonymousId ? { anonymousId } : {}),
});

/**
 * The account fields of `cli_command_success`, produced here and read in `index.ts`.
 */
export type EventAttribution = {
	accountId?: string;
	authMethod?: string;
};

/**
 * The account an invocation that presented no API key may claim, which is nothing at all
 * unless stored credentials named a user.
 *
 * Both fields are omitted together. An empty account reported under a named method describes
 * an authentication that did not happen, which is worse than reporting neither.
 *
 * Exported for tests.
 */
export const storedCredentialAttribution = (
	storedUserId: string | undefined,
): EventAttribution =>
	storedUserId ? { accountId: storedUserId, authMethod: OAUTH } : {};

/** A key to ask the API about, a file to read an id out of, or both. */
export type TelemetryCredential = {
	apiKey?: string;
	credentialsPath?: string;
};

/**
 * Which credential telemetry may describe this invocation with.
 *
 * `ensureAuth` records a context only when it selected a credential for this invocation, so a
 * missing context means the global auth middleware selected nothing before this ran. A key
 * sitting in `args.apiKey` is then not the credential the middleware chose — `neon profile list`
 * never used it — and must not be queried on its behalf, which would attribute the run to an
 * account it never authenticated as and add a telemetry-only API call. The local default is the
 * guess.
 *
 * The boundary is deliberately the credential the middleware selected, not every key a handler
 * may go on to use. Several `profile` subcommands authenticate inside their own handlers —
 * `create --api-key` verifies the key it is about to store, `rotate-key` mints and revokes — and
 * those runs are attributed to the local default rather than to the account the handler talked
 * to. Attributing them to that key puts an `identify` for the signed-in user beside an
 * `accountId` for a different account.
 *
 * A selected key records no file, because it authenticates as its own account rather than out
 * of one. Reading `DEFAULT` for it would identify the run as whoever is signed in locally, and
 * that borrowed id would suppress the API lookup that names the key's real owner.
 *
 * Exported for tests.
 */
export const telemetryCredential = (
	authContext: AuthContext | null,
	apiKey: string | undefined,
	defaultCredentialsPath: string,
): TelemetryCredential => {
	if (authContext === null) {
		return { credentialsPath: defaultCredentialsPath };
	}
	if (authContext.source === "api-key") {
		return { apiKey };
	}
	if (authContext.storage === "keyring") {
		return { apiKey };
	}
	return {
		apiKey,
		credentialsPath: authContext.credentialsPath ?? defaultCredentialsPath,
	};
};

let client: Analytics | undefined;
let clientInitialized = false;
let errorEventContext: ErrorEventContext | undefined;
let currentReferrer: string | undefined;
let activeAttemptArgs:
	| {
			configDir: string;
			apiHost?: string;
			_: (string | number)[];
	  }
	| undefined;
let refreshedAttempt: Attribution | undefined;
/** Set with the client, so it exists only when analytics is on. */
let anonymousId: string | undefined;

const resolveReferrer = (flagValue: unknown): string | undefined => {
	const resolved = getCliReferrer(flagValue, process.env);
	if (
		resolved === undefined &&
		((typeof flagValue === "string" && flagValue.trim() !== "") ||
			Boolean(process.env.NEON_REFERRER?.trim()))
	) {
		log.debug(
			"Ignoring invalid CLI referrer; expected a lowercase slug matching [a-z0-9][a-z0-9._-]{0,63}",
		);
	}
	return resolved;
};

type AnalyticsEventArgs = {
	_: (string | number)[];
	configDir?: string;
	output?: string;
	currentBranch?: boolean;
	question?: string;
	prompt?: string;
	terms?: string;
	query?: string;
	url?: string;
	referrer?: unknown;
};

type InputForm = "positional" | "flag";

type AnalyticsEventProperties = {
	version: string;
	command: string;
	flags: {
		output: string | undefined;
	};
	input_form?: InputForm;
	referrer?: string;
	ci: boolean;
	agent: ReturnType<typeof getCliAgent>;
	tty: ReturnType<typeof getTty>;
	githubEnvVars: ReturnType<typeof getGithubEnvVars>;
};

type ErrorEventContext = {
	version: string;
	referrer?: string;
	ci: boolean;
	agent: ReturnType<typeof getCliAgent>;
	tty: ReturnType<typeof getTty>;
};

/** Lets tests send to a local collector; the CLI itself always uses track.neon.tech. */
export const useAnalyticsClientForTests = (
	analytics: Analytics,
	testAnonymousId?: string,
) => {
	client = analytics;
	clientInitialized = true;
	anonymousId = testAnonymousId;
};

/**
 * Phase 1: Run before validation so the Segment client exists if any
 * middleware (e.g. auth) fails. Enables sendError() in the fail handler.
 * Does not resolve user id or send CLI Started.
 */
export const initAnalyticsClientMiddleware = (
	args: AnalyticsEventArgs & {
		analytics: boolean;
		name?: unknown;
	},
) => {
	// Reset before `ensureAuth` runs on a 401 retry so the retry's auth step
	// cannot trigger an in-handler refresh against the previous attempt.
	activeAttemptArgs = undefined;
	recordProfileArgument(args);
	if (!args.analytics || clientInitialized) {
		return;
	}
	// The offline `--current-branch` probe must make zero network calls. This
	// middleware runs before validation, so guard on the raw argv too (in case
	// the parsed `currentBranch` flag isn't populated this early): never create
	// the Segment client, which keeps trackEvent/closeAnalytics no-ops downstream.
	if (isCurrentBranchProbe(args) || hasCurrentBranchArgv()) {
		return;
	}
	clientInitialized = true;
	currentReferrer = resolveReferrer(args.referrer);
	errorEventContext = getErrorAnalyticsEventContext(args);
	client = new Analytics({
		writeKey: WRITE_KEY,
		host: "https://track.neon.tech",
	});
	log.debug("Initialized CLI analytics client");
	anonymousId = args.configDir
		? getOrCreateAnonymousId(args.configDir)
		: undefined;
	client.identify(analyticsIdentity(undefined, anonymousId));
};

type Attribution = {
	userId: string;
	accountId?: string;
	authMethod?: string;
	authData?: string;
	/** True when `analyticsMiddleware` fell back to the local DEFAULT credentials guess (no auth context yet). */
	guessed?: boolean;
};

/**
 * The attribution of the current attempt. A 401 retry runs the middleware again and starts a
 * new one; events keep the attempt they were tracked in, even while its lookup is in flight.
 */
let attribution: Attribution = { userId: "" };

/**
 * Every event goes out through this chain so events tracked while the account lookup is in
 * flight are sent after "CLI Started", with the user id the lookup resolves, in call order.
 */
let queue: Promise<void> = Promise.resolve();
const lookups = new Set<AbortController>();
let lookupsAborted = false;

const enqueue = (
	send: (analytics: Analytics, attempt: Attribution) => void,
) => {
	const analytics = client;
	if (!analytics) {
		return;
	}
	const attempt = attribution;
	queue = queue.then(() => {
		// Telemetry must never fail a command.
		try {
			send(analytics, attempt);
		} catch (err) {
			log.debug("Could not queue a CLI analytics event: %s", err);
		}
	});
};

const readStoredUserId = (
	configDir: string,
	authContext: AuthContext | null,
	fileToRead: string | undefined,
): string | undefined => {
	if (fileToRead !== undefined) {
		// Telemetry must never turn a damaged or unreadable credentials file into a failed command.
		try {
			const listing = storeFor(configDir).inspect({
				profile: authContext?.profile ?? "DEFAULT",
				storage: "file",
				path: fileToRead,
			});
			if (typeof listing.credentials?.user_id === "string") {
				return listing.credentials.user_id;
			}
			log.debug("No usable credentials at %s", fileToRead);
		} catch (err) {
			log.debug("Could not read %s: %s", fileToRead, err);
		}
		return undefined;
	}
	if (authContext?.storage === "keyring") {
		try {
			const listing = storeFor(configDir).inspect({
				profile: authContext.profile ?? "DEFAULT",
				storage: "keyring",
			});
			if (typeof listing.credentials?.user_id === "string") {
				return listing.credentials.user_id;
			}
		} catch (err) {
			log.debug("Could not read the OS keyring item: %s", err);
		}
	}
	return undefined;
};

const runAttemptLookup = (
	attempt: Attribution,
	args: {
		apiKey?: string;
		apiHost?: string;
		configDir: string;
	},
	authContext: AuthContext | null,
	controller: AbortController = new AbortController(),
): Promise<void> => {
	const { apiKey: keyToQuery, credentialsPath: fileToRead } =
		telemetryCredential(
			authContext,
			args.apiKey,
			credentialsPath(args.configDir),
		);

	const storedUserId = readStoredUserId(
		args.configDir,
		authContext,
		fileToRead,
	);
	if (storedUserId !== undefined) {
		attempt.userId = storedUserId;
	}

	lookups.add(controller);
	return (async () => {
		try {
			if (controller.signal.aborted) {
				return;
			}
			if (keyToQuery) {
				const apiClient = getApiClient({
					apiKey: keyToQuery,
					apiHost: args.apiHost,
				});
				const { data: authDetails } = await apiClient.getAuthDetails({
					signal: controller.signal,
				});
				attempt.accountId = authDetails.account_id;
				attempt.authMethod = authDetails.auth_method;
				attempt.authData = authDetails.auth_data;
				// Get user id if not org api key
				if (
					!attempt.userId &&
					authDetails.auth_method !== "api_key_org"
				) {
					const resp = await apiClient.getCurrentUserInfo({
						signal: controller.signal,
					});
					attempt.userId = resp.data.id;
				}
			} else {
				Object.assign(
					attempt,
					storedCredentialAttribution(attempt.userId),
				);
			}
		} catch (err) {
			log.debug("Failed to get user id from api", err);
		} finally {
			lookups.delete(controller);
		}
	})();
};

/**
 * Re-resolves attribution when a command that skipped global auth (such as
 * `neon init` or `neon login`) signs in inside its handler. No-op when
 * analytics is off, before `analyticsMiddleware` runs, on `profile` or
 * claimable sessions, or once this attempt already identified a user from a
 * selected credential.
 */
export const refreshAnalyticsAttribution = (opts?: {
	apiKey?: string;
	apiHost?: string;
	configDir?: string;
}): void => {
	if (!client || !activeAttemptArgs || closing) {
		return;
	}
	if (
		isProfileCommand(activeAttemptArgs) ||
		getAuthContext()?.source === "claimable"
	) {
		return;
	}
	const attempt = attribution;
	if ((attempt.userId && !attempt.guessed) || refreshedAttempt === attempt) {
		return;
	}
	refreshedAttempt = attempt;
	const refreshArgs = {
		configDir: opts?.configDir ?? activeAttemptArgs.configDir,
		apiHost: opts?.apiHost ?? activeAttemptArgs.apiHost,
		apiKey: opts?.apiKey,
	};
	const authContext = getAuthContext();
	// Register the controller now so closeAnalytics() can abort this queued
	// refresh even if an earlier lookup times out first.
	const controller = new AbortController();
	lookups.add(controller);
	let previousUserId = "";
	// Chain after already-queued pre-sign-in events (e.g. CLI Started,
	// cli_init_start) so mutating `attempt` never races with them.
	queue = queue.then(async () => {
		if (lookupsAborted || controller.signal.aborted) {
			lookups.delete(controller);
			return;
		}
		if (attempt.userId && !attempt.guessed) {
			lookups.delete(controller);
			return;
		}
		previousUserId = attempt.userId;
		attempt.guessed = false;
		attempt.userId = "";
		attempt.accountId = undefined;
		attempt.authMethod = undefined;
		attempt.authData = undefined;
		await runAttemptLookup(attempt, refreshArgs, authContext, controller);
		if (!attempt.userId) {
			refreshedAttempt = undefined;
		}
	});
	enqueue((analytics, current) => {
		if (current.userId && current.userId !== previousUserId) {
			analytics.identify(analyticsIdentity(current.userId, anonymousId));
		}
	});
};

/**
 * Phase 2: Run after auth. Starts resolving the user id from credentials and returns; the
 * command does not wait for it. Identify and CLI Started go out once it settles.
 */
export const analyticsMiddleware = (args: {
	analytics: boolean;
	apiKey?: string;
	apiHost?: string;
	configDir: string;
	_: (string | number)[];
	[key: string]: unknown;
}) => {
	if (!client || !args.analytics) {
		return;
	}
	if (isCurrentBranchProbe(args)) {
		return;
	}

	currentReferrer = resolveReferrer(args.referrer);
	activeAttemptArgs = {
		configDir: args.configDir,
		apiHost: args.apiHost,
		_: args._,
	};

	const authContext = getAuthContext();
	const attempt: Attribution = {
		userId: attribution.userId,
		guessed: authContext === null,
	};
	attribution = attempt;

	const startedProperties = getAnalyticsEventProperties(args);
	const lookup = runAttemptLookup(attempt, args, authContext);
	queue = queue.then(() => lookup);

	enqueue((analytics, { userId }) => {
		analytics.identify(analyticsIdentity(userId, anonymousId));
		analytics.track({
			...analyticsIdentity(userId, anonymousId),
			event: "CLI Started",
			properties: startedProperties,
			context: {
				direct: true,
			},
		});
	});
};

/** How long closing waits for an unfinished account lookup before aborting it. */
const ATTRIBUTION_WAIT_MS = 1000;

let closing: Promise<void> | undefined;
const errorReports: Promise<void>[] = [];

/**
 * Send queued events, then close the client and flush. Later calls share the first close: the
 * psql launcher starts one while psql runs, and a second `closeAndFlush` would only make the SDK
 * warn about overlapping flushes. `timeout` bounds the whole close, lookup wait included.
 */
export const closeAnalytics = (opts?: { timeout?: number }): Promise<void> => {
	const analytics = client;
	if (!analytics) {
		return Promise.resolve();
	}
	if (closing && opts?.timeout !== undefined) {
		return untilDeadline(closing, Date.now() + opts.timeout);
	}
	if (!closing) {
		const started = Date.now();
		closing = (async () => {
			// With a caller budget, the lookup gets at most half of it so the flush keeps the rest.
			const wait = Math.min(
				ATTRIBUTION_WAIT_MS,
				(opts?.timeout ?? Infinity) / 2,
			);
			let timer: NodeJS.Timeout | undefined;
			const timedOut = await Promise.race([
				queue.then(() => false),
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(true), wait);
				}),
			]);
			clearTimeout(timer);
			if (timedOut) {
				lookupsAborted = true;
				log.debug(
					"Account lookup unfinished; sending events without it",
				);
				for (const controller of lookups) {
					controller.abort();
				}
				await queue;
			}
			log.debug("Flushing CLI analytics");
			// `timeout` bounds how long we wait for in-flight events to flush so a
			// slow / unreachable track.neon.tech can't hang a short-lived command.
			// The SDK treats a 0 timeout as no limit, so never pass less than 1.
			const flush =
				opts?.timeout === undefined
					? undefined
					: {
							timeout: Math.max(
								1,
								opts.timeout - (Date.now() - started),
							),
						};
			await analytics.closeAndFlush(flush);
			await settleErrorReports(
				opts?.timeout === undefined
					? undefined
					: started + opts.timeout,
			);
			log.debug("Flushed CLI analytics");
		})();
	}
	return closing;
};

const untilDeadline = async (work: Promise<unknown>, deadline: number) => {
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([
		work,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
		}),
	]);
	clearTimeout(timer);
};

const settleErrorReports = async (deadline: number | undefined) => {
	const reports = Promise.all(errorReports);
	if (deadline === undefined) {
		await reports;
		return;
	}
	await untilDeadline(reports, deadline);
};

const getErrorAnalyticsEventContext = (
	args: AnalyticsEventArgs,
): ErrorEventContext => {
	const referrer = getCliReferrer(args.referrer, process.env);
	return {
		version: pkg.version,
		...(referrer ? { referrer } : {}),
		ci: isCi(),
		agent: getCliAgent(process.env),
		tty: getTty(),
	};
};

// `nak_live_…` is the credential token id (also AWS_ACCESS_KEY_ID). CLI Started
// joins argv, so `credentials reveal <tokenId>` would otherwise ship the key id.
const CREDENTIAL_TOKEN_ID = /\bnak_live_[0-9a-f]+\b/gi;

export const redactCredentialTokenIds = (text: string): string =>
	text.replace(CREDENTIAL_TOKEN_ID, "nak_live_<redacted>");

const PROFILE_PLACEHOLDER = "<redacted profile>";

/**
 * Replaces each name where it stands on its own. A dot is a boundary, so `credentials.work.json`
 * becomes `credentials.<redacted profile>.json`; longer names are tried first, so `bob.personal`
 * is replaced whole rather than leaving `.personal` behind `bob`. A name touching `<` or `>` is
 * left alone, so one cannot match inside a placeholder.
 */
export const redactProfileNames = (
	text: string,
	names: readonly string[],
): string => {
	const alternatives = [...new Set(names)]
		.filter((name) => name.trim() !== "" && name !== DEFAULT_PROFILE)
		.sort((a, b) => b.length - a.length)
		.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	if (alternatives.length === 0) {
		return text;
	}
	const pattern = new RegExp(
		`(?<![\\w<>-])(?:${alternatives.join("|")})(?![\\w<>-])`,
		"g",
	);
	return text.replace(pattern, PROFILE_PLACEHOLDER);
};

/**
 * Names from `profiles.json` that this run did not type reach an error through the list
 * `Unknown profile` prints and the reasons a malformed file is rejected
 * (`@neon-internals/cli-core/profiles`). The list becomes one placeholder, so the message does
 * not vary with how many profiles a user has. Any quoted `profile "…"` is replaced too.
 */
const redactStoredProfileNames = (text: string): string =>
	text
		.replace(
			/(Known profiles: ).*?(?=\. Create it with )/g,
			"$1<redacted profiles>",
		)
		.replace(
			/(profiles file: )"[\s\S]*"( is not a valid profile name)/g,
			`$1"${PROFILE_PLACEHOLDER}"$2`,
		)
		.replace(
			/\b(profile )"([^"\n]*)"/gi,
			(_match, lead: string, name: string) =>
				name === DEFAULT_PROFILE
					? `${lead}"${name}"`
					: `${lead}"${PROFILE_PLACEHOLDER}"`,
		);

let typedProfileArgument: string | undefined;

/** The name a `profile` subcommand takes as its argument. Every other command's `name` is a resource. */
const recordProfileArgument = (args: {
	_: (string | number)[];
	name?: unknown;
}): void => {
	typedProfileArgument =
		isProfileCommand(args) && typeof args.name === "string"
			? args.name
			: undefined;
};

/**
 * Error text as telemetry may send it: no credential token ids, no profile names. Stored names
 * go first, because a typed name such as `with` would otherwise break the text they match on.
 */
export const redactErrorText = (text: string): string => {
	const { profileFlag, profileEnv } = credentialInputs();
	const typed = [profileFlag, profileEnv, typedProfileArgument ?? ""].flatMap(
		(name) => [name, name.trim()],
	);
	return redactProfileNames(
		redactStoredProfileNames(redactCredentialTokenIds(text)),
		typed,
	);
};

/**
 * Frames get only the credential redaction: they are code paths, where a typed name like `dist`
 * would match a directory.
 */
const redactStack = (err: Error): string | undefined => {
	const stack = err.stack;
	if (!stack) {
		return stack;
	}
	const header = err.message ? `${err.name}: ${err.message}` : err.name;
	const frames = stack.startsWith(header)
		? header.length
		: stack.search(/\n {4}at /);
	return frames === -1
		? redactErrorText(stack)
		: `${redactErrorText(stack.slice(0, frames))}${redactCredentialTokenIds(stack.slice(frames))}`;
};

export const getErrorAnalyticsEventProperties = (
	err: Error,
	errCode: ErrorCode,
	context?: ErrorEventContext,
) => {
	const apiError = isNeonApiError(err) ? err : undefined;
	const requestId = apiError?.headers?.["x-neon-ret-request-id"];

	return {
		...context,
		message: redactErrorText(err.message),
		stack: redactStack(err),
		errCode,
		statusCode: apiError?.status,
		requestId,
	};
};

export const sendError = (err: Error, errCode: ErrorCode) => {
	if (!client) {
		return;
	}
	const apiError = isNeonApiError(err) ? err : undefined;
	const requestId = apiError?.headers?.["x-neon-ret-request-id"];
	if (requestId) {
		log.debug("Failed request ID: %s", requestId);
	}
	const properties = getErrorAnalyticsEventProperties(
		err,
		errCode,
		errorEventContext,
	);
	enqueue((analytics, { userId }) => {
		analytics.track({
			event: "CLI Error",
			...analyticsIdentity(userId, anonymousId),
			properties,
		});
	});
	log.debug("Sent CLI error event: %s", errCode);
	if (
		(errCode === "UNKNOWN_ERROR" && isUnexpectedError(err)) ||
		err instanceof UnreadableResponseError
	) {
		const report = import("./error_reporting.js")
			.then(({ reportUnexpectedError }) =>
				reportUnexpectedError(err, redactCredentialTokenIds),
			)
			.catch((reportError: unknown) => {
				log.debug(
					"Could not report the error to Sentry: %s",
					reportError,
				);
			});
		errorReports.push(report);
		// The psql launcher starts closing before psql runs; a later close must still wait for this.
		if (closing) {
			closing = closing.then(() => report);
		}
	}
};

export const trackEvent = (
	event: string,
	properties: TrackParams["properties"],
) => {
	if (!client) {
		return;
	}
	const payload =
		currentReferrer &&
		(properties === undefined || !("referrer" in properties))
			? { ...properties, referrer: currentReferrer }
			: properties;
	enqueue((analytics, { userId }) => {
		analytics.track({
			event,
			...analyticsIdentity(userId, anonymousId),
			properties: payload,
		});
	});
	log.debug("Sent CLI event: %s", event);
};

/** Whether this process sends telemetry: analytics is on and the client was created. */
export const isAnalyticsActive = (): boolean => client !== undefined;

/**
 * Tracks cli_command_success. The account fields come from the lookup, which may still be in
 * flight when the command finishes, so they are read when the event is sent.
 */
export const trackCommandSuccess = (
	args: Parameters<typeof commandSuccessProperties>[0],
) => {
	if (!client) {
		return;
	}
	const properties = commandSuccessProperties(args);
	enqueue((analytics, { userId, accountId, authMethod, authData }) => {
		analytics.track({
			event: "cli_command_success",
			...analyticsIdentity(userId, anonymousId),
			properties: { ...properties, accountId, authMethod, authData },
		});
	});
};

/**
 * CLI Started runs before interactive pickers. Resolved template, agent-setup,
 * init path, and install scope ride on cli_command_success via this
 * process-local slot. Yargs never sees those choices.
 */
export type CommandAgentSetup =
	| "plugin"
	| "skills-mcp"
	| "skills"
	| "mcp"
	| "mixed"
	| "skip";
export type CommandInitKind = "empty-template" | "empty-skip" | "existing";
export type CommandInstallScope = "project" | "global";
export type CommandToolingKind = "plugins" | "skills" | "mcp";

export type CommandSuccessExtras = {
	template?: string;
	agent_setup?: CommandAgentSetup;
	tooling_installed?: CommandToolingKind[];
	init_kind?: CommandInitKind;
	scope?: CommandInstallScope;
	skills?: SkillsTelemetry;
	/** The stored session had expired and the person signed in again before the command ran. */
	expired_session_sign_in?: true;
};

let commandSuccessExtras: CommandSuccessExtras = {};

export const recordCommandSuccessExtras = (
	patch: CommandSuccessExtras,
): void => {
	commandSuccessExtras = { ...commandSuccessExtras, ...patch };
};

export const recordScaffoldedTemplate = (templateId: string): void => {
	recordCommandSuccessExtras({ template: templateId });
};

export const takeCommandSuccessExtras = (): CommandSuccessExtras => {
	const extras = commandSuccessExtras;
	commandSuccessExtras = {};
	return extras;
};

export const commandSuccessProperties = (
	args: AnalyticsEventArgs & {
		projectId?: string;
		branchId?: string;
		accountId?: string;
		authMethod?: string;
		authData?: string;
	},
) => ({
	...getAnalyticsEventProperties(args),
	projectId: args.projectId,
	branchId: args.branchId,
	accountId: args.accountId,
	authMethod: args.authMethod,
	authData: args.authData,
	...takeCommandSuccessExtras(),
});

const analyticsCommand = (args: AnalyticsEventArgs): string => {
	const command = args._.join(" ");
	const prompt = args.question ?? args.prompt;
	const raw =
		args._[0] !== "ask" || typeof prompt !== "string"
			? command
			: `${command} ${prompt}`;
	return redactCredentialTokenIds(raw);
};

const inputForm = (args: AnalyticsEventArgs): InputForm | undefined => {
	const [positional, flag] =
		args._[0] === "ask"
			? [args.question, args.prompt]
			: args._[0] === "docs"
				? [args.terms, args.query]
				: [undefined, undefined];
	if (positional !== undefined) return "positional";
	if (flag !== undefined) return "flag";
	return undefined;
};

export const getAnalyticsEventProperties = (
	args: AnalyticsEventArgs,
): AnalyticsEventProperties => {
	const form = inputForm(args);
	const referrer = getCliReferrer(args.referrer, process.env);
	return {
		version: pkg.version,
		command: analyticsCommand(args),
		flags: {
			output: args.output,
		},
		...(form ? { input_form: form } : {}),
		...(referrer ? { referrer } : {}),
		ci: isCi(),
		agent: getCliAgent(process.env),
		tty: getTty(),
		githubEnvVars: getGithubEnvVars(process.env),
	};
};
