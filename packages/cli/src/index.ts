import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import {
	analyticsMiddleware,
	closeAnalytics,
	initAnalyticsClientMiddleware,
	isAnalyticsActive,
	recordCommand,
	recordCommandSuccessExtras,
	sendError,
	takeCommandSuccessExtras,
	trackCommandSuccess,
} from "./analytics.js";
import {
	codeFromBody,
	isNeonApiError,
	messageFromBody,
	type NeonApiClient,
	spendingLimitErrorMessage,
	UnreadableResponseError,
} from "./api.js";
import { AuthRefreshError, defaultClientID } from "./auth.js";
import { recoverFrom401 } from "./auth_recovery.js";
import { ensureAuth } from "./commands/auth.js";
import { lazyCommands, preloadCommand } from "./commands/manifest.js";
import { defaultDir, ensureConfigDir } from "./config.js";
import {
	currentContextFile,
	enrichFromContext,
	envProjectId,
} from "./context.js";
import {
	errorCodeOf,
	isNetworkError,
	NETWORK_ERROR_MESSAGE,
} from "./errors.js";
import {
	failOnUsageError,
	isBareParentCommand,
	matchedCommands,
	showHelp,
	showUsageErrorHelp,
	UsageError,
} from "./help.js";
import { invocationHosts } from "./hosts.js";
import { rewriteUnknownAgentArg } from "./init/unknown_agent_arg.js";
import { log } from "./log.js";
import pkg from "./pkg.js";
import { recoverFromSSO } from "./sso_recovery.js";
import {
	notifyIfUpdateAvailable,
	shouldRunSkillsNotifier,
} from "./update_notifier.js";
import { getCliName } from "./utils/cli_name.js";
import { fillInArgs, resolveApiKeyFromEnv } from "./utils/middlewares.js";
import {
	collapseRepeatedFlags,
	declaredOptions,
} from "./utils/repeated_flags.js";
import { isStagingApiHost } from "./utils/staging.js";

const NO_SUBCOMMANDS_VERBS = [
	// `api <path>` has a handler but no subcommands (like `status`), so the
	// help-fallback middleware must not intercept a bare `neon api /projects`.
	"api",

	// aliases
	"auth",
	"login",
	"me",

	// aliases
	"cs",
	"connection-string",

	"psql",

	"set-context",

	"checkout",

	"link",

	"open",

	"init",

	"mcp",

	"plugins",
	"plugin",

	"skills",
	"skill",

	"ask",

	// `docs <terms>` searches; bare `neon docs` prints help from the docs builder.
	"docs",

	"feedback",

	"incidents",

	"dev",

	"deploy",

	// `diff <compare-branch>` has a handler but no subcommands (like `status`),
	// so the help-fallback middleware must not intercept a bare `neon diff main`.
	"diff",

	"bootstrap",

	// alias of `config status`
	"status",

	"verify",
];

// A named profile can record its own hosts, so the defaults depend on the arguments.
const hosts = invocationHosts(hideBin(process.argv));

// When a subcommand's handler throws, yargs 17 leaves its parent command in the parse context, so
// parsing the same instance again resolves `branches branches delete` without its positionals.
// Each attempt builds its own.
const makeBuilder = (): yargs.Argv => {
	const builder: yargs.Argv = yargs(hideBin(process.argv))
		.scriptName(pkg.name)
		.locale("en")
		.usage("$0 <command> [options]")
		.parserConfiguration({
			"populate--": true,
			"sort-commands": true,
			// yargs otherwise rewrites numeric-looking tokens after `--` into numbers (`1e3` becomes
			// 1000) before they reach psql. Declared positionals keep their own `type` either way.
			"parse-positional-numbers": false,
		})
		.help()
		.option("output", {
			alias: "o",
			group: "Global options:",
			describe: "Set output format",
			type: "string",
			choices: ["json", "yaml", "table"],
			default: "table",
		})
		.option("api-host", {
			describe: "The API host",
			hidden: true,
			default: hosts.apiHost,
		})
		// Setup config directory
		.option("config-dir", {
			describe: "Path to config directory",
			group: "Global options:",
			type: "string",
			default: defaultDir,
		})
		.option("profile", {
			describe:
				"Named credentials to use, from profiles.json (default: NEON_PROFILE, else DEFAULT)",
			group: "Global options:",
			type: "string",
		})
		.option("force-auth", {
			describe: "Force authentication",
			type: "boolean",
			hidden: true,
			default: false,
		})
		.middleware(ensureConfigDir)
		.options({
			"oauth-host": {
				description: "URL to Neon OAuth host",
				hidden: true,
				default: hosts.oauthHost,
			},
			"client-id": {
				description: "OAuth client id",
				hidden: true,
				type: "string",
				default: defaultClientID,
			},
			"api-key": {
				describe: "API key",
				group: "Global options:",
				type: "string",
				// Take the next token as the value even when it looks like an option, so
				// `--api-key -` binds the dash rather than being read as a command of its own.
				// `profile create` gives `-` its meaning; everywhere else it is just a value.
				nargs: 1,
				// The default must never be the value of NEON_API_KEY: yargs renders an
				// option's default into every help screen, so that printed the user's key
				// verbatim on `neon --help`. `resolveApiKeyFromEnv` reads the env var
				// instead, and `defaultDescription` names it in help without its value.
				default: "",
				defaultDescription: "NEON_API_KEY",
			},
			apiClient: {
				hidden: true,
				coerce: (v) => v as NeonApiClient,
				default: null as unknown as NeonApiClient,
			},
			"context-file": {
				describe: "Context file",
				group: "Global options:",
				type: "string",
				default: currentContextFile,
			},
			color: {
				group: "Global options:",
				describe:
					"Colorize the output. Example: --no-color, --color false",
				type: "boolean",
				default: true,
			},
			analytics: {
				describe:
					"Manage analytics. Example: --no-analytics, --analytics false",
				group: "Global options:",
				type: "boolean",
				default: true,
			},
			referrer: {
				describe: "Referral source for attribution",
				type: "string",
				hidden: true,
				coerce: (value: unknown) =>
					Array.isArray(value) ? value.at(-1) : value,
			},
		})
		// Before `resolveApiKeyFromEnv`, which replaces a repeated `--api-key` with NEON_API_KEY.
		.middleware((args) => {
			collapseRepeatedFlags(args, declaredOptions(builder));
		}, true)
		.middleware((args) => {
			fillInArgs(args);
		}, true)
		.middleware(resolveApiKeyFromEnv, true)
		.middleware(() => {
			recordCommand(() => matchedCommands(builder));
		}, true)
		.middleware(initAnalyticsClientMiddleware, true)
		.help(false)
		.group("help", "Global options:")
		.option("help", {
			describe: "Show help",
			type: "boolean",
			default: false,
		})
		.alias("help", "h")
		// Before validation, so a missing required option can't turn `--help` into an error.
		.middleware(async (args) => {
			if (args.help) {
				await showHelp(builder);
			}
		}, true)
		.middleware(async (args) => {
			if (
				(args._.length === 1 &&
					!NO_SUBCOMMANDS_VERBS.includes(args._[0] as string)) ||
				(args._.length > 1 && isBareParentCommand(builder, args._))
			) {
				await showHelp(builder);
			}
		})
		.middleware(ensureAuth)
		.middleware(enrichFromContext as any)
		.middleware(analyticsMiddleware)
		// @types/yargs declares builders synchronous; yargs 17 awaits a builder's promise.
		.command(
			lazyCommands({
				staging: isStagingApiHost(hosts.apiHost),
			}) as any,
		)
		.strictCommands()
		.version(pkg.version)
		.group("version", "Global options:")
		.alias("version", "v")
		.completion()
		.scriptName(getCliName())
		.epilog(
			"For more information, visit https://neon.com/docs/reference/neon-cli",
		)
		.wrap(null)
		.fail(failOnUsageError);
	return builder;
};

async function handleError(
	builder: yargs.Argv,
	msg: string,
	err: unknown,
	canRetry: boolean,
): Promise<boolean> {
	// What follows `--` belongs to the command that runs there, such as `npm test -h`.
	const doubleDash = process.argv.indexOf("--");
	const own =
		doubleDash === -1 ? process.argv : process.argv.slice(0, doubleDash);
	if (own.some((arg) => arg === "--help" || arg === "-h")) {
		await showHelp(builder);
		process.exit(0);
	}

	if (err instanceof UsageError) {
		await showUsageErrorHelp(err);
	}

	// Log stack trace if available
	if (err instanceof Error && err.stack) {
		log.debug("Stack: %s", err.stack);
	}

	if (err instanceof Error) {
		const rewritten = rewriteUnknownAgentArg({
			message: err.message,
			argv: process.argv,
			cliName: getCliName(),
		});
		if (rewritten !== undefined) {
			const error = new Error(rewritten);
			sendError(error, errorCodeOf(error));
			log.error(error.message);
			return false;
		}
	}

	if (err instanceof AuthRefreshError) {
		log.error(err.message);
		sendError(err, "AUTH_FAILED");
		return false;
	}

	// A connection-level failure (no response ever reached us) reads as a cryptic
	// `fetch failed` from the @neon/sdk / global `fetch` path. Detect it first and
	// swap in one clear "check your connection" hint. We deliberately do not retry
	// here: re-running the whole command could re-trigger a non-idempotent step
	// (e.g. project create), so retries belong at the request layer.
	if (isNetworkError(err)) {
		log.error(NETWORK_ERROR_MESSAGE);
		const error =
			err instanceof Error ? err : new Error(NETWORK_ERROR_MESSAGE);
		sendError(error, "NETWORK_ERROR");
		return false;
	}

	if (isNeonApiError(err)) {
		if (err.code === "ECONNABORTED") {
			log.error("Request timed out");
			sendError(err, "REQUEST_TIMEOUT");
			return false;
		} else if (
			codeFromBody(err.data) === "SSO_AUTHORIZATION_REQUIRED" ||
			codeFromBody(err.data) === "SSO_ORG_CREDS_ONLY"
		) {
			// SSO authorization errors are detected by CODE, not HTTP status: Neon masks org
			// access-denials as 404 (existence-hiding), so these arrive as 403 OR 404 with the
			// machine code in the body. recoverFromSSO opens the step-up URL and retries for the
			// recoverable code, or prints terminal guidance for SSO_ORG_CREDS_ONLY.
			const recovered = await recoverFromSSO(err, canRetry);
			if (recovered) {
				return true;
			}
			// recoverFromSSO already surfaced the guidance; don't fall through to a generic retry.
			sendError(err, "AUTH_FAILED");
			return false;
		} else if (err.status === 401) {
			sendError(err, "AUTH_FAILED");
			return await recoverFrom401(canRetry);
		} else {
			const serverMessage =
				spendingLimitErrorMessage(err.data, err) ??
				messageFromBody(err.data);
			if (serverMessage) {
				log.error(serverMessage);
			} else if (err instanceof UnreadableResponseError) {
				log.error(err.message);
			} else {
				// A response without a message (e.g. a 404 for an unknown route) would
				// otherwise exit 1 with nothing on stderr.
				log.error(
					[
						`HTTP ${err.status ?? ""} ${err.statusText ?? ""}`.trim(),
						err.requestPath,
					]
						.filter(Boolean)
						.join(" | "),
				);
			}
			const fromEnv = envProjectId();
			// Only the project itself or its branch list, the first request a project-scoped command
			// makes: a 404 further down means the project exists and something inside it is missing.
			if (
				fromEnv &&
				(err.status === 403 || err.status === 404) &&
				[`/projects/${fromEnv}`, `/projects/${fromEnv}/branches`].some(
					(suffix) => err.requestPath?.endsWith(suffix),
				)
			) {
				log.info(
					`The project ID ${fromEnv} came from NEON_PROJECT_ID. Unset it, or pass --project-id.`,
				);
			}
			log.debug(
				"status: %d %s | path: %s",
				err.status,
				err.statusText,
				err.requestPath,
			);
			sendError(err, "API_ERROR");
			return false;
		}
	} else {
		const error =
			err instanceof Error ? err : new Error(msg || "Unknown error");
		const code = errorCodeOf(error);
		sendError(error, code);
		// The completion summary already reported this failure.
		if (code !== "NEON_INIT_FAILED") {
			log.error(error.message);
			await showRegionsWithRealtime(error.message);
		}
		return false;
	}
}

async function showRegionsWithRealtime(message: string): Promise<void> {
	if (!message.includes("Realtime isn't available for project")) return;
	const { regionsWith } = await import("./utils/product_regions.js");
	const regions = await regionsWith("Realtime");
	if (regions) log.info("Regions with Realtime: %s", regions.join(", "));
}

void (async () => {
	// Main loop with max 2 attempts (initial + 1 retry):
	let attempts = 0;
	const MAX_ATTEMPTS = 2;

	while (attempts < MAX_ATTEMPTS) {
		const builder = makeBuilder();
		await preloadCommand(builder, hideBin(process.argv));
		try {
			const args = await builder.argv;
			const configDir =
				typeof args.configDir === "string"
					? args.configDir
					: defaultDir;

			if (isAnalyticsActive()) {
				const { readSkillsTelemetry } = await import(
					"./skills/freshness.js"
				);
				const skills = readSkillsTelemetry({
					configDir,
					cwd: process.cwd(),
				});
				if (skills !== undefined)
					recordCommandSuccessExtras({ skills });
			}
			// Send analytics for a successful attempt
			trackCommandSuccess(args);
			if (args._.length === 0 || args.help) {
				await showHelp(builder);
				process.exit(0);
			}

			await closeAnalytics();
			const notifier = {
				commandPath: args._.map(String),
				configDir,
				currentBranch: Boolean(args.currentBranch),
				output: typeof args.output === "string" ? args.output : "table",
			};
			notifyIfUpdateAvailable({
				...notifier,
				currentVersion: pkg.version,
			});
			if (shouldRunSkillsNotifier(notifier)) {
				const { notifyIfSkillsOutdated } = await import(
					"./skills/freshness.js"
				);
				notifyIfSkillsOutdated({
					configDir: notifier.configDir,
					cwd: process.cwd(),
				});
			}
			break;
		} catch (err) {
			takeCommandSuccessExtras();
			attempts++;
			const shouldRetry = await handleError(
				builder,
				"",
				err,
				attempts < MAX_ATTEMPTS,
			);
			if (!shouldRetry || attempts >= MAX_ATTEMPTS) {
				await closeAnalytics();
				process.exit(1);
			}
			// If shouldRetry is true and we haven't hit max attempts, loop continues
		}
	}
})();
