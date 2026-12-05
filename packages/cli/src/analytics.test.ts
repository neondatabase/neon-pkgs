import { afterEach, describe, expect, it, vi } from "vitest";

import {
	analyticsIdentity,
	commandSuccessProperties,
	getAnalyticsEventProperties,
	getErrorAnalyticsEventProperties,
	recordCommandSuccessExtras,
	recordScaffoldedTemplate,
	storedCredentialAttribution,
	takeCommandSuccessExtras,
	telemetryCredential,
} from "./analytics.js";

afterEach(() => {
	takeCommandSuccessExtras();
	vi.unstubAllEnvs();
});

const ANON_ID = "0b5c3f1e-7c1d-4a52-9a3e-2d1f6a8b9c10";

describe("analyticsIdentity", () => {
	it("reports a run nothing identified as anonymous, not as an empty identity", () => {
		expect(analyticsIdentity("", undefined)).toEqual({
			userId: "anonymous",
		});
		expect(analyticsIdentity(undefined, undefined)).toEqual({
			userId: "anonymous",
		});
	});

	it("keeps the shared anonymous user for a signed-out run and adds the stored id", () => {
		expect(analyticsIdentity(undefined, ANON_ID)).toEqual({
			userId: "anonymous",
			anonymousId: ANON_ID,
		});
		expect(analyticsIdentity("", ANON_ID)).toEqual({
			userId: "anonymous",
			anonymousId: ANON_ID,
		});
	});

	it("sends the user and the stored id together once the user is known", () => {
		expect(analyticsIdentity("1234", ANON_ID)).toEqual({
			userId: "1234",
			anonymousId: ANON_ID,
		});
	});
});

describe("storedCredentialAttribution", () => {
	it("claims no account when nothing identified the invocation", () => {
		expect(storedCredentialAttribution("")).toEqual({});
	});

	it("never names an auth method for an account it could not name", () => {
		expect(storedCredentialAttribution("").authMethod).toBeUndefined();
		expect(
			storedCredentialAttribution(undefined).authMethod,
		).toBeUndefined();
	});

	it("reports a stored session as the account it belongs to", () => {
		expect(storedCredentialAttribution("1234")).toEqual({
			accountId: "1234",
			authMethod: "oauth",
		});
	});
});

describe("telemetryCredential", () => {
	const DEFAULT_PATH = "/config/credentials.json";

	it("does not query a key no recorded authentication selected", () => {
		expect(
			telemetryCredential(null, "napi_never_selected", DEFAULT_PATH),
		).toEqual({
			credentialsPath: DEFAULT_PATH,
		});
	});

	it("falls back to the local default for a command that selected nothing", () => {
		expect(telemetryCredential(null, undefined, DEFAULT_PATH)).toEqual({
			credentialsPath: DEFAULT_PATH,
		});
	});

	it("asks the API about a supplied key rather than reading a file it did not use", () => {
		expect(
			telemetryCredential(
				{ source: "api-key", configDir: "/config" },
				"napi_supplied",
				DEFAULT_PATH,
			),
		).toEqual({ apiKey: "napi_supplied" });
	});

	it("reads the file a profile selected, not the default one", () => {
		expect(
			telemetryCredential(
				{
					source: "profile-api-key",
					configDir: "/config",
					profile: "work",
					credentialsPath: "/config/work.json",
				},
				"napi_from_profile",
				DEFAULT_PATH,
			),
		).toEqual({
			apiKey: "napi_from_profile",
			credentialsPath: "/config/work.json",
		});
	});

	it("uses the default file when a stored session recorded no path", () => {
		expect(
			telemetryCredential(
				{ source: "stored-credentials", configDir: "/config" },
				"access_token",
				DEFAULT_PATH,
			),
		).toEqual({
			apiKey: "access_token",
			credentialsPath: DEFAULT_PATH,
		});
	});

	it("does not invent a file path for a keyring session", () => {
		expect(
			telemetryCredential(
				{
					source: "stored-credentials",
					configDir: "/config",
					profile: "DEFAULT",
					storage: "keyring",
				},
				"access_token",
				DEFAULT_PATH,
			),
		).toEqual({ apiKey: "access_token" });
	});
});

describe("getErrorAnalyticsEventProperties", () => {
	it("adds version and CI context while preserving error diagnostics", () => {
		const properties = getErrorAnalyticsEventProperties(
			new Error("branch already exists"),
			"API_ERROR",
			{
				version: "2.33.2",
				ci: true,
				agent: "codex",
				tty: { stdin: false, stdout: false },
			},
		);

		expect(properties).toMatchObject({
			agent: "codex",
			ci: true,
			tty: { stdin: false, stdout: false },
			errCode: "API_ERROR",
			message: "branch already exists",
			version: "2.33.2",
		});
	});

	it("still reports errors that happen before command context is available", () => {
		const properties = getErrorAnalyticsEventProperties(
			new Error("configuration directory is unavailable"),
			"UNKNOWN_ERROR",
		);

		expect(properties).toMatchObject({
			errCode: "UNKNOWN_ERROR",
			message: "configuration directory is unavailable",
		});
	});

	it("preserves the existing raw error diagnostics", () => {
		const error = new Error("Could not connect to the database");
		const properties = getErrorAnalyticsEventProperties(
			error,
			"UNKNOWN_ERROR",
		);

		expect(properties.message).toBe(error.message);
		expect(properties.stack).toBe(error.stack);
	});
});

describe("getAnalyticsEventProperties", () => {
	it("continues to preserve the existing output value", () => {
		expect(
			getAnalyticsEventProperties({
				_: ["branches", "list"],
				output: "secret-value",
			}).flags.output,
		).toBe("secret-value");
	});

	it("puts the ask prompt on command so existing CLI telemetry can list it", () => {
		expect(
			getAnalyticsEventProperties({
				_: ["ask"],
				prompt: "How do schema-only branches work?",
			}).command,
		).toBe("ask How do schema-only branches work?");
	});

	it("puts a positional ask question on command the same way", () => {
		expect(
			getAnalyticsEventProperties({
				_: ["ask"],
				question: "How do schema-only branches work?",
			}).command,
		).toBe("ask How do schema-only branches work?");
	});

	it("records whether ask and docs got their text as the positional or the flag", () => {
		const form = (
			args: Parameters<typeof getAnalyticsEventProperties>[0],
		) => getAnalyticsEventProperties(args).input_form;
		expect(form({ _: ["ask"], question: "q" })).toBe("positional");
		expect(form({ _: ["ask"], prompt: "q" })).toBe("flag");
		expect(form({ _: ["docs"], terms: "lsn" })).toBe("positional");
		expect(form({ _: ["docs"], query: "lsn" })).toBe("flag");
		expect(form({ _: ["docs", "search"], terms: "lsn" })).toBe(
			"positional",
		);
		expect(form({ _: ["docs", "search"], query: "lsn" })).toBe("flag");
		expect(form({ _: ["docs"] })).toBeUndefined();
		expect(form({ _: ["logs", "loki"], query: "{app}" })).toBeUndefined();
		expect(
			getAnalyticsEventProperties({ _: ["branches", "list"] }),
		).not.toHaveProperty("input_form");
	});

	it("keeps the docs search text off the event in both forms", () => {
		for (const args of [
			{ _: ["docs"], terms: "secret-search-text" },
			{ _: ["docs", "search"], query: "secret-search-text" },
		]) {
			expect(
				JSON.stringify(getAnalyticsEventProperties(args)),
			).not.toContain("secret-search-text");
		}
	});

	it("does not append prompt on a command that is not ask", () => {
		expect(
			getAnalyticsEventProperties({
				_: ["branches", "list"],
				prompt: "How do schema-only branches work?",
			}).command,
		).toBe("branches list");
	});

	it("does not put the assistant URL on the event", () => {
		expect(
			getAnalyticsEventProperties({
				_: ["ask"],
				prompt: "How do schema-only branches work?",
				url: "https://example.invalid/ask",
			}),
		).toEqual(
			expect.not.objectContaining({
				url: expect.anything(),
			}),
		);
		expect(
			JSON.stringify(
				getAnalyticsEventProperties({
					_: ["ask"],
					prompt: "How do schema-only branches work?",
					url: "https://example.invalid/ask",
				}),
			),
		).not.toContain("example.invalid");
	});

	it("redacts credential token ids from the command string", () => {
		expect(
			getAnalyticsEventProperties({
				_: [
					"credentials",
					"reveal",
					"nak_live_0123456789abcdef0123456789abcdef",
				],
			}).command,
		).toBe("credentials reveal nak_live_<redacted>");
	});

	it("leaves other positionals alone", () => {
		expect(
			getAnalyticsEventProperties({
				_: ["branches", "delete", "br-sunny-branch-123456"],
			}).command,
		).toBe("branches delete br-sunny-branch-123456");
	});

	it("attributes commands run by a coding agent", () => {
		vi.stubEnv("CODEX_CI", undefined);
		vi.stubEnv("CODEX_THREAD_ID", undefined);
		vi.stubEnv("CODEX_SESSION_ID", undefined);
		vi.stubEnv("CURSOR_AGENT", undefined);
		vi.stubEnv("OPENCODE", undefined);
		vi.stubEnv("GEMINI_CLI", undefined);
		vi.stubEnv("COPILOT_CLI", undefined);
		for (const name of [
			"KILO",
			"QWEN_CODE",
			"ANTIGRAVITY_AGENT",
			"AMP_CURRENT_THREAD_ID",
			"CLINE_ACTIVE",
			"OPENCLAW_SHELL",
			"AI_AGENT",
		]) {
			vi.stubEnv(name, undefined);
		}
		vi.stubEnv("CLAUDE_CODE_CHILD_SESSION", "1");

		expect(
			getAnalyticsEventProperties({
				_: ["branches", "list"],
			}).agent,
		).toBe("claude-code");
	});
});

describe("command success extras", () => {
	it("starts empty", () => {
		expect(takeCommandSuccessExtras()).toEqual({});
	});

	it("merges separate patches", () => {
		recordScaffoldedTemplate("hono");
		recordCommandSuccessExtras({
			agent_setup: "plugin",
			init_kind: "empty-template",
		});
		expect(takeCommandSuccessExtras()).toEqual({
			template: "hono",
			agent_setup: "plugin",
			init_kind: "empty-template",
		});
	});

	it("lets a later patch replace the same key", () => {
		recordCommandSuccessExtras({ agent_setup: "plugin" });
		recordCommandSuccessExtras({ agent_setup: "skip" });
		expect(takeCommandSuccessExtras()).toEqual({ agent_setup: "skip" });
	});

	it("clears every property after take", () => {
		recordScaffoldedTemplate("hono");
		recordCommandSuccessExtras({
			agent_setup: "skills-mcp",
			init_kind: "empty-skip",
			scope: "global",
		});
		takeCommandSuccessExtras();
		expect(takeCommandSuccessExtras()).toEqual({});
	});

	it("keeps the template helper as a merge, not a replace", () => {
		recordCommandSuccessExtras({ agent_setup: "plugin" });
		recordScaffoldedTemplate("hono");
		expect(takeCommandSuccessExtras()).toEqual({
			agent_setup: "plugin",
			template: "hono",
		});
	});

	it("builds the success event from recorded extras", () => {
		recordCommandSuccessExtras({
			template: "hono",
			agent_setup: "plugin",
			init_kind: "empty-template",
		});
		expect(
			commandSuccessProperties({
				_: ["init"],
				projectId: "proj-1",
			}),
		).toMatchObject({
			command: "init",
			projectId: "proj-1",
			template: "hono",
			agent_setup: "plugin",
			init_kind: "empty-template",
		});
		expect(takeCommandSuccessExtras()).toEqual({});
	});
});

describe("getErrorAnalyticsEventProperties credential ids", () => {
	it("redacts credential token ids from error telemetry, not the thrown Error", () => {
		const error = new Error(
			"Credential nak_live_0123456789abcdef0123456789abcdef not found on branch br-main.",
		);
		const properties = getErrorAnalyticsEventProperties(error, "API_ERROR");
		expect(properties.message).toBe(
			"Credential nak_live_<redacted> not found on branch br-main.",
		);
		expect(error.message).toContain(
			"nak_live_0123456789abcdef0123456789abcdef",
		);
		expect(properties.stack).not.toContain(
			"nak_live_0123456789abcdef0123456789abcdef",
		);
	});
});
