import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertValidProfileName,
	DEFAULT_PROFILE,
	resolveProfile,
} from "@neon-internals/cli-core/profiles";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	analyticsIdentity,
	commandSuccessProperties,
	getAnalyticsEventProperties,
	getErrorAnalyticsEventProperties,
	initAnalyticsClientMiddleware,
	recordCommandSuccessExtras,
	recordScaffoldedTemplate,
	redactProfileNames,
	storedCredentialAttribution,
	takeCommandSuccessExtras,
	telemetryCredential,
} from "./analytics.js";
import { matchErrorCode } from "./errors.js";
import { resolveApiKeyFromEnv } from "./utils/middlewares.js";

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

	it("drops what Postgres reported, which can name the user's tables and indexes", () => {
		const error = new Error(
			'dropDatabaseExtensions(proj/br-main) failed. Postgres said: "cannot drop extension lakebase_vector because other objects depend on it". Detail: index docs_embedding_idx depends on operator class vector_cosine_ops for access method lakebase_ann. Hint: Use DROP ... CASCADE to drop the dependent objects too. Postgres rolled back the transaction, so nothing changed.',
		);
		const properties = getErrorAnalyticsEventProperties(
			error,
			"UNKNOWN_ERROR",
		);

		const expected =
			"dropDatabaseExtensions(proj/br-main) failed. Postgres said: <redacted>. Postgres rolled back the transaction, so nothing changed.";
		expect(properties.message).toBe(expected);
		expect(properties.stack).toContain(expected);
		expect(properties.stack).not.toContain("docs_embedding_idx");
	});

	it("drops what the SQL endpoint reported, which can name the user's roles", () => {
		const properties = getErrorAnalyticsEventProperties(
			new Error(
				"createDatabaseExtensions(proj/br-main) failed: the Neon SQL endpoint returned HTTP 500. The SQL endpoint said: \"password authentication failed for user 'app_owner'\".",
			),
			"UNKNOWN_ERROR",
		);

		expect(properties.message).toBe(
			"createDatabaseExtensions(proj/br-main) failed: the Neon SQL endpoint returned HTTP 500. The SQL endpoint said: <redacted>.",
		);
	});

	it("drops what a Function threw while it loaded, which can quote a secret", () => {
		const threw =
			"deployed bundle failed to load: Invalid key sk-secret.\nGot: postgres://u:pw@host/db";
		const messages = [
			`These function deployments were not confirmed complete:\n  • "a" deployment 1 failed: ${threw}\n  • "b" deployment 2 failed: ${threw}\nFix it and deploy again. If it works locally, check it.`,
			`Function deployment a/1 failed: ${threw}\nFix it and deploy again. If it works locally, check it.`,
		];
		for (const message of messages) {
			const properties = getErrorAnalyticsEventProperties(
				new Error(message),
				"UNKNOWN_ERROR",
			);
			expect(properties.message).toBe(
				message
					.split(threw)
					.join("deployed bundle failed to load: <redacted>"),
			);
			expect(properties.stack).not.toMatch(/sk-secret|postgres:/);
		}
	});

	it("drops a function name that was rejected, and the one suggested for it", () => {
		const { message, stack } = getErrorAnalyticsEventProperties(
			new Error(
				'"acme "crm"" is not a valid function slug: use 1-20 lowercase letters and digits, no hyphens. Try "acmecrm".',
			),
			"INVALID_ARGUMENT",
		);
		expect(message).toBe(
			'"<redacted>" is not a valid function slug: use 1-20 lowercase letters and digits, no hyphens.',
		);
		expect(stack).not.toContain("acme");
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

	it("records referrer from the --referrer flag or NEON_REFERRER", () => {
		vi.stubEnv("NEON_REFERRER", undefined);
		expect(
			getAnalyticsEventProperties({
				_: ["init"],
				referrer: "pglite",
			}).referrer,
		).toBe("pglite");
		expect(
			commandSuccessProperties({
				_: ["init"],
				referrer: "pglite",
			}).referrer,
		).toBe("pglite");

		vi.stubEnv("NEON_REFERRER", "pglite");
		expect(
			getAnalyticsEventProperties({
				_: ["init"],
			}).referrer,
		).toBe("pglite");

		vi.stubEnv("NEON_REFERRER", undefined);
		expect(
			getAnalyticsEventProperties({
				_: ["init"],
			}),
		).not.toHaveProperty("referrer");
		expect(
			getAnalyticsEventProperties({
				_: ["init"],
				referrer: "napi_0123456789abcdef",
			}),
		).not.toHaveProperty("referrer");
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

	it("says whether link was asked to create the branch", () => {
		for (const create of [true, false]) {
			expect(
				getAnalyticsEventProperties({ _: ["link"], create }),
			).toMatchObject({ create_branch: create });
		}
		expect(
			getAnalyticsEventProperties({ _: ["checkout"], create: true }),
		).not.toHaveProperty("create_branch");
	});

	it("sends the ID of a branch and never its name", () => {
		const branchId = (value: unknown) =>
			commandSuccessProperties({ _: ["link"], branchId: value }).branchId;
		expect(branchId("br-cool-lab-a1b2c3d4")).toBe("br-cool-lab-a1b2c3d4");
		for (const other of [
			"my-feature",
			true,
			123,
			["br-cool-lab-a1b2c3d4"],
		]) {
			expect(branchId(other)).toBeUndefined();
		}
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

describe("profile names in error telemetry", () => {
	const dirs: string[] = [];
	const configWith = (profiles: Record<string, unknown>): string => {
		const dir = mkdtempSync(join(tmpdir(), "neon-profile-telemetry-"));
		dirs.push(dir);
		writeFileSync(
			join(dir, "profiles.json"),
			JSON.stringify({ version: 1, profiles }),
		);
		return dir;
	};
	/** The two global middlewares that record the run's profile inputs, in `index.ts` order. */
	const run = (args: { _: string[]; profile?: string; name?: string }) => {
		resolveApiKeyFromEnv({ ...args });
		initAnalyticsClientMiddleware({ ...args, analytics: false });
	};
	const thrown = (fn: () => unknown): Error => {
		try {
			fn();
		} catch (error) {
			if (error instanceof Error) return error;
		}
		throw new Error("expected an error");
	};
	const telemetry = (error: Error) =>
		getErrorAnalyticsEventProperties(error, matchErrorCode(error.message));

	afterEach(() => {
		vi.unstubAllEnvs();
		run({ _: [] });
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("replaces the typed name and the stored names of `Unknown profile`", () => {
		const dir = configWith({
			DEFAULT: { credentials: "credentials.json" },
			"acme-prod": { credentials: "credentials.acme-prod.json" },
			"bob.personal": { credentials: "credentials.bob.personal.json" },
		});
		run({ _: ["projects", "list"], profile: "alice-secret" });
		const error = thrown(() => resolveProfile(dir, "alice-secret"));
		const properties = telemetry(error);

		expect(properties.message).toBe(
			'Unknown profile "<redacted profile>". Known profiles: <redacted profiles>. Create it with `neon profile create <redacted profile>`.',
		);
		expect(properties.errCode).toBe("UNKNOWN_ERROR");
		for (const name of ["alice-secret", "acme-prod", "bob.personal"]) {
			expect(properties.stack).not.toContain(name);
		}
		expect(error.message).toContain("alice-secret");
	});

	it("replaces NEON_PROFILE and the argument of a profile subcommand", () => {
		vi.stubEnv("NEON_PROFILE", "  from-env ");
		run({ _: ["profile", "create"], name: "carol secret!" });

		expect(
			telemetry(new Error("Profile from-env holds a browser sign-in."))
				.message,
		).toBe("Profile <redacted profile> holds a browser sign-in.");
		expect(
			telemetry(thrown(() => assertValidProfileName("carol secret!")))
				.message,
		).toBe(
			'Invalid profile name "<redacted profile>". Use letters, digits, dot, dash or underscore, starting with a letter or digit.',
		);
	});

	it("keeps the error code the original message matched", () => {
		run({ _: ["projects", "list"], profile: "acme-prod" });
		const properties = telemetry(
			new Error(
				'Not signed in: profile "acme-prod" has no stored credential, and this shell has no terminal to start a browser sign-in from.',
			),
		);

		expect(properties.errCode).toBe("NOT_SIGNED_IN");
		expect(properties.message).toBe(
			'Not signed in: profile "<redacted profile>" has no stored credential, and this shell has no terminal to start a browser sign-in from.',
		);
	});

	it("leaves stack frames and resources named by another command's --name alone", () => {
		run({ _: ["branches", "create"], profile: "src", name: "main" });
		const error = new Error(
			'Branch main already exists for profile "src".',
		);
		const properties = telemetry(error);

		expect(properties.message).toBe(
			'Branch main already exists for profile "<redacted profile>".',
		);
		expect(properties.stack).toBe(
			`Error: ${properties.message}${error.stack?.slice(`Error: ${error.message}`.length)}`,
		);
		expect(properties.stack).toMatch(/[\\/]src[\\/]/);
	});

	it("replaces stored names quoted by a malformed profiles.json", () => {
		for (const [profiles, name] of [
			[{ "acme\nprod": { credentials: "x.json" } }, "acme\nprod"],
			[{ "acme-prod": {} }, "acme-prod"],
			[
				{ "acme-prod": { credentials: "x.json", apiHost: "nope" } },
				"acme-prod",
			],
		] as const) {
			const dir = configWith(profiles);
			const message = telemetry(
				thrown(() => resolveProfile(dir, DEFAULT_PROFILE)),
			).message;
			expect(message).not.toContain(name);
			expect(message).toContain('"<redacted profile>"');
		}
	});

	it("replaces stored names whatever word the run typed", () => {
		const dir = configWith({ "acme-prod": { credentials: "x.json" } });
		for (const word of [
			"it",
			"with",
			"Create",
			"Known",
			"profiles",
			"profile",
		]) {
			run({ _: ["projects", "list"], profile: word });
			const message = telemetry(
				thrown(() => resolveProfile(dir, "alice-secret")),
			).message;
			expect(message).not.toContain("acme-prod");
			expect(message).not.toContain("<<");
		}
	});

	it("ignores a typed name that is only whitespace", () => {
		vi.stubEnv("NEON_PROFILE", " ");
		run({ _: ["projects", "list"] });
		const message =
			'Fix the file before working with profile "DEFAULT" — it is the only record.';

		expect(telemetry(new Error(message)).message).toBe(message);
	});

	it("leaves frames alone when the stack no longer starts with the message", () => {
		run({ _: ["projects", "list"], profile: "src" });
		const error = new Error("profile src is unusable");
		const frames = error.stack?.slice(error.stack.indexOf("\n")) ?? "";
		error.message = "changed after it was thrown";

		expect(telemetry(error).stack).toBe(
			`Error: profile <redacted profile> is unusable${frames}`,
		);
	});

	it("matches whole names only, dots included", () => {
		const names = [
			"work",
			"bob",
			"bob.personal",
			"a+b(c",
			"profile",
			"DEFAULT",
		];

		expect(
			redactProfileNames(
				"credentials.work.json, network, work-2, bob.personal, a+b(c, profile DEFAULT, <redacted profile>",
				names,
			),
		).toBe(
			"credentials.<redacted profile>.json, network, work-2, <redacted profile>, <redacted profile>, <redacted profile> DEFAULT, <redacted profile>",
		);
		expect(redactProfileNames("work", [])).toBe("work");
	});
});
