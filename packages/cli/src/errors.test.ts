import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import {
	type CredentialInputs,
	recordCredentialInputs,
} from "@neon-internals/cli-core/auth_selection";
import { afterEach, describe, expect, it } from "vitest";

import type { AuthContext } from "./auth_context.js";
import { formatCheckoutPolicyFailure } from "./commands/checkout.js";
import { projectAccessMessage } from "./commands/link.js";
import { parseEnvPullKeys } from "./env_services.js";
import { errorCodeOf, isNetworkError, matchErrorCode } from "./errors.js";
import { searchConfigProblem } from "./functions/scaffold.js";
import { UsageError } from "./help.js";
import { pluginsGitError } from "./plugins/plan.js";
import { missingNpxMessage } from "./utils/package_manager.js";

/** What `config add search` reports for a project whose installed `@neon/config` is `version`. */
const searchConfigProblemFor = (version: string): string => {
	const project = mkdtempSync(join(tmpdir(), "neonctl-search-config-"));
	try {
		const installed = join(project, "node_modules/@neon/config");
		mkdirSync(join(installed, "dist"), { recursive: true });
		writeFileSync(
			join(installed, "package.json"),
			JSON.stringify({ version }),
		);
		writeFileSync(join(installed, "dist/index.js"), "export {};\n");
		const problem = searchConfigProblem(project);
		if (problem === undefined)
			throw new Error("expected a search config problem");
		return problem;
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
};

describe("matchErrorCode", () => {
	it("counts --env NEON_FUNCTION_<SLUG>_BASE_URL apart from unknown errors", () => {
		let thrown: unknown;
		try {
			parseEnvPullKeys(["NEON_FUNCTION_HELLO_BASE_URL"], "--env");
		} catch (error) {
			thrown = error;
		}
		if (!(thrown instanceof Error)) {
			throw new Error(
				"parseEnvPullKeys accepted a legacy function URL key",
			);
		}
		expect(matchErrorCode(thrown.message)).toBe("LEGACY_FUNCTION_ENV_KEY");
	});

	it("maps known message shapes to their codes", () => {
		expect(matchErrorCode("Unknown command: frobnicate")).toBe(
			"UNKNOWN_COMMAND",
		);
		expect(matchErrorCode("Missing required argument: project-id")).toBe(
			"MISSING_ARGUMENT",
		);
		expect(
			matchErrorCode('Pass a question: `neon ask "<question>"`.'),
		).toBe("MISSING_ARGUMENT");
		expect(matchErrorCode("Setup did not finish.")).toBe(
			"NEON_INIT_FAILED",
		);
		expect(
			matchErrorCode(
				"No Neon project is linked here, and a project-scoped API key cannot list projects to pick one (not allowed).",
			),
		).toBe("PROJECT_NOT_LINKED");
	});

	it("counts a project the credential cannot see apart from unknown errors, for every credential source", () => {
		const contexts: (AuthContext | null)[] = [
			null,
			{ source: "api-key", apiKeyFrom: "env", configDir: "" },
			{ source: "api-key", apiKeyFrom: "flag", configDir: "" },
			{ source: "profile-api-key", profile: "ci.prod", configDir: "" },
			{ source: "stored-credentials", profile: "work", configDir: "" },
			{ source: "claimable", configDir: "" },
		];
		for (const context of contexts) {
			expect(
				matchErrorCode(projectAccessMessage("ghost-project", context)),
			).toBe("PROJECT_NOT_ACCESSIBLE");
		}
	});

	it("classifies neon init and agent-setup failures by their message", () => {
		const cases: [string, string][] = [
			[
				"No interactive terminal. Re-run with -y to set up this directory with Recommended defaults: `neon init -y`.",
				"NON_INTERACTIVE",
			],
			["Authentication timed out after 10 minutes", "AUTH_TIMEOUT"],
			[
				"The Neon authorization server rejected the sign-in: access_denied. Run the command again to sign in.",
				"AUTH_REJECTED",
			],
			[
				'Not signed in: profile "DEFAULT" holds a session that has expired, and this shell has no terminal to start a browser sign-in from.\nSign in with a browser on this machine: `neon login`',
				"AUTH_EXPIRED",
			],
			[
				'Not signed in: profile "work" holds a session that has expired.\nSign in with a browser on this machine: `neon login --profile work`',
				"AUTH_EXPIRED",
			],
			[
				'Cannot run interactive auth in CI. Profile "DEFAULT" holds a session that has expired.\nSet NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.',
				"AUTH_EXPIRED",
			],
			[
				'Not signed in: profile "DEFAULT" has no stored credential, and this shell has no terminal to start a browser sign-in from.',
				"NOT_SIGNED_IN",
			],
			[
				"neon skills needs Node.js 22.20.0 or newer to run the skills CLI. This process is Node.js 22.14.0. Upgrade Node.js, then retry.",
				"NODE_VERSION_UNSUPPORTED",
			],
			[missingNpxMessage("neon plugins", "plugins CLI"), "NPX_NOT_FOUND"],
			[
				"skills CLI failed:\nFailed to clone https://github.com/neondatabase/agent-skills.git: Error: spawn git ENOENT",
				"GIT_NOT_FOUND",
			],
			[pluginsGitError({ kind: "missing" }).message, "GIT_NOT_FOUND"],
			[
				pluginsGitError({ kind: "broken", detail: "exit code 1" })
					.message,
				"GIT_NOT_FOUND",
			],
			[
				'Downloading Neon skills needs Git, and "git" was not found on PATH. Install Git (https://git-scm.com/downloads) or add it to PATH, then retry.\nRetry with: neon skills --agent cursor -y',
				"GIT_NOT_FOUND",
			],
			[
				'Failed to install Neon agent skills for: neon.\nDownloading Neon skills needs Git, and "git" was not found on PATH. Install Git (https://git-scm.com/downloads) or add it to PATH, then retry.\nRetry with: neon skills -s neon --agent cursor -y',
				"GIT_NOT_FOUND",
			],
			["skills CLI failed:\nboom", "SKILLS_CLI_FAILED"],
			[
				"Could not read npm's release settings with `npm config get npm-version offline before min-release-age`:\nnpm error code EACCES\nRetry with: neon skills --agent cursor -y",
				"SKILLS_CLI_FAILED",
			],
			[
				"Failed to install Neon agent skills for: Cursor.\nskills CLI failed:\nboom\nRetry with: neon skills --agent cursor -y",
				"SKILLS_CLI_FAILED",
			],
			[
				'Cannot install the Neon plugin for GitHub Copilot CLI: "copilot" was not found on PATH. Install it or add it to PATH, then retry.',
				"AGENT_COMMAND_UNAVAILABLE",
			],
			[
				"Failed to install the Neon plugin for: github-copilot-cli.\nplugins CLI failed:\nboom\nRetry with: neon plugins --agent github-copilot-cli -y",
				"PLUGINS_CLI_FAILED",
			],
			[
				"plugins CLI failed:\nboom\nRetry with: neon plugins --agent cursor -y",
				"PLUGINS_CLI_FAILED",
			],
			[
				"plugins CLI timed out after 120 seconds.\nRetry with: neon plugins --agent cursor -y",
				"PLUGINS_CLI_FAILED",
			],
			[
				"Could not install the Neon dependencies with npm (ERESOLVE).",
				"DEPENDENCY_INSTALL_FAILED",
			],
			[
				'These function deployments were not confirmed complete; every other plan step was applied:\n  • "api" deployment 2 failed: boom',
				"FUNCTION_BUILD_UNFINISHED",
			],
			[
				formatCheckoutPolicyFailure({
					branchName: "dev",
					branchId: "br-dev",
					failure:
						'These function deployments were not confirmed complete; every other plan step was applied:\n  • "api" deployment 1 did not complete within 600s',
				}),
				"FUNCTION_BUILD_UNFINISHED",
			],
			[searchConfigProblemFor("1.16.0"), "SEARCH_CONFIG_OUTDATED"],
			["Unknown commands: foo, bar", "UNKNOWN_COMMAND"],
			["Missing required arguments: name, src", "MISSING_ARGUMENT"],
			[
				"No project linked at the repository root (.neon).",
				"PROJECT_NOT_LINKED",
			],
			[
				"Branch dev not found.\nAvailable branches: main, staging",
				"RESOURCE_NOT_FOUND",
			],
			[
				formatCheckoutPolicyFailure({
					branchName: "dev",
					branchId: "br-dev",
					failure: "module not found",
				}),
				"UNKNOWN_ERROR",
			],
			["Database not found: app", "RESOURCE_NOT_FOUND"],
			["No default branch found", "RESOURCE_NOT_FOUND"],
			["No projects found", "RESOURCE_NOT_FOUND"],
			// The endpoint type is empty when the user gave none.
			["No  endpoint found for the branch: br-dev", "RESOURCE_NOT_FOUND"],
			[
				"No read_only endpoint found for the branch: br-dev",
				"RESOURCE_NOT_FOUND",
			],
			[
				"Multiple projects found, please provide one with the --project-id option (or NEON_PROJECT_ID)",
				"AMBIGUOUS_RESOURCE",
			],
			[
				"More than one role found in branch br-dev. Please specify the owner name. Roles: a, b",
				"AMBIGUOUS_RESOURCE",
			],
			[
				'Invalid path "projects". API paths must start with "/".',
				"INVALID_ARGUMENT",
			],
			["Invalid --lsn value: x.", "INVALID_ARGUMENT"],
			[
				"--create needs the name of the branch, such as",
				"INVALID_ARGUMENT",
			],
			[
				"--create can't be used with --clear, because",
				"INVALID_ARGUMENT",
			],
			["Pass either --list or --describe, not both.", "INVALID_ARGUMENT"],
			[
				'"my-api" is not a valid function slug: use 1-20 lowercase letters and digits, no hyphens. Try "myapi".',
				"INVALID_ARGUMENT",
			],
			[
				"--dir and --force need a template: neon functions add hello --template <id>",
				"INVALID_ARGUMENT",
			],
			[
				"Pass the function's name as the argument, such as `neon functions add hello`.",
				"MISSING_ARGUMENT",
			],
			// Files the CLI downloaded, not something the user passed.
			[
				"Invalid function registry: templates[0] repeats an id.",
				"UNKNOWN_ERROR",
			],
		];
		for (const [message, code] of cases) {
			expect(matchErrorCode(message), message).toBe(code);
		}
	});

	it("falls back to UNKNOWN_ERROR for unmatched / empty messages", () => {
		expect(matchErrorCode("something else entirely")).toBe("UNKNOWN_ERROR");
		expect(matchErrorCode(undefined)).toBe("UNKNOWN_ERROR");
	});
});

describe("errorCodeOf", () => {
	it("uses the code a usage or platform error carries when its message has none", () => {
		expect(errorCodeOf(new UsageError("Invalid values:", "help"))).toBe(
			"INVALID_ARGUMENT",
		);
		expect(
			errorCodeOf(new PlatformError(ErrorCode.PushConflict, "conflict")),
		).toBe("PLATFORM_PUSH_CONFLICT");
	});

	it("prefers the message's code", () => {
		expect(
			errorCodeOf(new UsageError("Unknown command: foo", "help")),
		).toBe("UNKNOWN_COMMAND");
	});

	it("keeps an unexpected error unknown, so it is still reported to Sentry", () => {
		expect(errorCodeOf(new TypeError("Invalid header value"))).toBe(
			"UNKNOWN_ERROR",
		);
		expect(
			errorCodeOf(
				Object.assign(new TypeError("boom"), {
					code: "INVALID_ARGUMENT",
				}),
			),
		).toBe("UNKNOWN_ERROR");
	});

	it("knows every code of @neon/config and no other", () => {
		for (const code of Object.values(ErrorCode)) {
			expect(errorCodeOf(new PlatformError(code, "failed"))).toBe(code);
		}
		expect(
			errorCodeOf(new PlatformError("PLATFORM_FROM_NEON_TS", "failed")),
		).toBe("UNKNOWN_ERROR");
	});

	it("ignores other codes, such as Node's", () => {
		const error = Object.assign(new Error("EACCES: permission denied"), {
			code: "EACCES",
		});
		expect(errorCodeOf(error)).toBe("UNKNOWN_ERROR");
	});
});

describe("isNetworkError", () => {
	it("detects a Node fetch failure whose cause carries the socket code", () => {
		// What `await fetch(...)` rejects with when the host is unreachable: a bare
		// `TypeError: fetch failed` with the real code one level down on `cause`.
		const cause = Object.assign(new Error("getaddrinfo ENOTFOUND"), {
			code: "ENOTFOUND",
		});
		const err = Object.assign(new TypeError("fetch failed"), { cause });
		expect(isNetworkError(err)).toBe(true);
	});

	it('detects a browser-style "Failed to fetch" message', () => {
		expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
	});

	it("does not mask a PlatformError quoting another tool's fetch failure", () => {
		const uvFailure = new PlatformError(
			ErrorCode.InvalidConfig,
			'Function "api": installing its dependencies failed.\nerror: Failed to fetch: `https://pypi.org/simple/fastapi/`',
		);
		expect(isNetworkError(uvFailure)).toBe(false);
		// The API adapter's own network failures still count, through their cause.
		const cause = Object.assign(new TypeError("fetch failed"), {
			cause: Object.assign(new Error("connect ECONNREFUSED"), {
				code: "ECONNREFUSED",
			}),
		});
		expect(
			isNetworkError(
				new PlatformError(ErrorCode.NetworkError, "Could not reach", {
					cause,
				}),
			),
		).toBe(true);
	});

	it('detects a "Network Error" message', () => {
		expect(isNetworkError(new Error("Network Error"))).toBe(true);
	});

	it("detects a top-level socket code without a wrapping message", () => {
		expect(
			isNetworkError(
				Object.assign(new Error("connect failed"), {
					code: "ECONNREFUSED",
				}),
			),
		).toBe(true);
	});

	it("does not treat an HTTP API error as a network error", () => {
		// A real 4xx/5xx must still surface to the user, never be swallowed as "offline".
		const apiError = {
			response: { status: 404, data: { message: "not found" } },
		};
		expect(isNetworkError(apiError)).toBe(false);
		expect(isNetworkError(new Error("Project not found"))).toBe(false);
	});

	it("does not treat an axios timeout (ECONNABORTED) as a network error", () => {
		// Timeouts have their own dedicated message in the CLI; keep them distinct.
		const timeout = Object.assign(
			new Error("timeout of 60000ms exceeded"),
			{
				code: "ECONNABORTED",
			},
		);
		expect(isNetworkError(timeout)).toBe(false);
	});

	it("returns false for non-error values", () => {
		expect(isNetworkError(null)).toBe(false);
		expect(isNetworkError(undefined)).toBe(false);
		expect(isNetworkError("fetch failed")).toBe(false);
	});
});

const NO_INPUTS: CredentialInputs = {
	apiKeyFlag: "",
	apiKeyEnv: "",
	profileEnv: "",
	profileFlag: "",
	configDir: "",
};

describe("projectAccessMessage", () => {
	afterEach(() => {
		recordCredentialInputs(NO_INPUTS);
	});

	it("names a non-default profile in the commands it suggests", () => {
		const message = projectAccessMessage("ghost-project", {
			source: "stored-credentials",
			profile: "work",
			configDir: "",
		});
		expect(message).toContain("`neon me --profile work`");
		expect(message).toContain("`neon login --profile work`");
	});

	it("leaves --profile out for the default profile chosen by default", () => {
		const message = projectAccessMessage("ghost-project", {
			source: "stored-credentials",
			profile: "DEFAULT",
			configDir: "",
		});
		expect(message).toContain("`neon me`");
		expect(message).toContain("`neon login`");
		expect(message).not.toContain("--profile DEFAULT");
	});

	it("names --profile DEFAULT when it was passed, since NEON_API_KEY would otherwise win", () => {
		recordCredentialInputs({ ...NO_INPUTS, profileFlag: "DEFAULT" });
		const message = projectAccessMessage("ghost-project", {
			source: "stored-credentials",
			profile: "DEFAULT",
			configDir: "",
		});
		expect(message).toContain("`neon me --profile DEFAULT`");
		expect(message).toContain("`neon login --profile DEFAULT`");
	});

	it("offers --profile for NEON_API_KEY, which --profile outranks", () => {
		const message = projectAccessMessage("ghost-project", {
			source: "api-key",
			apiKeyFrom: "env",
			configDir: "",
		});
		expect(message).toContain(
			"Project 'ghost-project' was not found, or NEON_API_KEY cannot access it.",
		);
		expect(message).toContain(
			"re-run this command with `--profile <name>`",
		);
		expect(message).toContain(
			"NEON_API_KEY takes precedence over NEON_PROFILE and the DEFAULT profile",
		);
	});

	it("names --profile DEFAULT when NEON_PROFILE selected it", () => {
		recordCredentialInputs({ ...NO_INPUTS, profileEnv: "DEFAULT" });
		const message = projectAccessMessage("ghost-project", {
			source: "stored-credentials",
			profile: "DEFAULT",
			configDir: "",
		});
		expect(message).toContain("`neon me --profile DEFAULT`");
		expect(message).toContain("`neon login --profile DEFAULT`");
	});
});
