import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect } from "vitest";

import { type RecordedRequest, test } from "../test_utils/fixtures";

const PROJECT = ["--project-id", "test"];
const MAIN = "/projects/test/branches/br-main-branch-123456";
const TOKEN = "nt_live_credclaude12_secret";
const GATEWAY =
	"https://br-main-branch-123456-api.ai.c-1.us-east-2.aws.neon.tech";

type ShimReport = {
	argv: string[];
	envNames: string[];
	tokenPresent: boolean;
	settingsPath: string | null;
	settingsMode: string | null;
	settings: Record<string, unknown> | null;
};

/** What `mocks/bin/claude` printed. */
const shimReport = (stdout: string): ShimReport => {
	const line = stdout
		.split("\n")
		.find((candidate) => candidate.startsWith('{"claude-shim":'));
	if (!line) {
		throw new Error(`mocks/bin/claude did not run. stdout: ${stdout}`);
	}
	return (JSON.parse(line) as { "claude-shim": ShimReport })["claude-shim"];
};

const expectedSettings = (base: string, model = "claude-sonnet-5-5") => ({
	apiKeyHelper: "printenv NEON_CLAUDE_GATEWAY_TOKEN",
	env: {
		ANTHROPIC_BASE_URL: `${base}/anthropic`,
		ANTHROPIC_API_KEY: "",
		ANTHROPIC_AUTH_TOKEN: "",
		CLAUDE_CODE_USE_BEDROCK: "",
		CLAUDE_CODE_USE_VERTEX: "",
		ANTHROPIC_MODEL: model,
		ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
		ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
		ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
		CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
	},
});

const recorder = () => {
	const requests: RecordedRequest[] = [];
	return { requests, onRequest: (r: RecordedRequest) => requests.push(r) };
};

const credentialPosts = (requests: RecordedRequest[], branch = MAIN) =>
	requests.filter(
		(r) => r.method === "POST" && r.path === `${branch}/credentials`,
	);

const gatewayGets = (requests: RecordedRequest[]) =>
	requests.filter(
		(r) => r.method === "GET" && r.path.endsWith("/ai_gateway"),
	);

const revokes = (requests: RecordedRequest[]) =>
	requests.filter(
		(r) =>
			r.method === "DELETE" &&
			r.path === `${MAIN}/credentials/cred-claude-123`,
	);

const emptyBinDir = () => mkdtempSync(join(tmpdir(), "neon-claude-nobin-"));

describe("claude", () => {
	test("launches claude with launch-scoped settings and forwards args after --", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const startedAt = Date.now();
		const { stdout, stderr } = await testCliCommand(
			["claude", ...PROJECT, "--", "-p", "Reply with: pong", "--verbose"],
			{ snapshot: false, onRequest },
		);
		const report = shimReport(stdout);

		expect(report.argv).toEqual([
			"--settings",
			report.settingsPath,
			"-p",
			"Reply with: pong",
			"--verbose",
		]);
		expect(report.settings).toEqual(expectedSettings(GATEWAY));
		expect(report.settingsMode).toBe("600");
		expect(dirname(report.settingsPath ?? "")).toContain(tmpdir());

		// The token reaches claude only through its environment.
		expect(report.tokenPresent).toBe(true);
		expect(report.envNames).toContain("NEON_CLAUDE_GATEWAY_TOKEN");
		expect(JSON.stringify(report.argv)).not.toContain(TOKEN);
		expect(JSON.stringify(report.settings)).not.toContain(TOKEN);
		expect(stdout).not.toContain(TOKEN);
		expect(stderr).not.toContain(TOKEN);

		expect(gatewayGets(requests)).toHaveLength(1);
		const [post] = credentialPosts(requests);
		expect(post.body).toMatchObject({
			scopes: ["ai_gateway:invoke"],
			principal_type: "user",
		});
		const body = post.body as { name: string; expires_at: string };
		expect(body.name).toMatch(/^neon-claude main \d{14}$/);
		const ttl = Date.parse(body.expires_at) - startedAt;
		expect(ttl).toBeGreaterThan(12 * 3600_000 - 60_000);
		expect(ttl).toBeLessThan(12 * 3600_000 + 60_000);

		// Revoked and cleaned up on exit.
		expect(revokes(requests)).toHaveLength(1);
		expect(existsSync(dirname(report.settingsPath ?? ""))).toBe(false);
	});

	test("--model and --token-ttl", async ({ testCliCommand }) => {
		const { requests, onRequest } = recorder();
		const startedAt = Date.now();
		const { stdout } = await testCliCommand(
			[
				"claude",
				...PROJECT,
				"--model",
				"claude-opus-5-5",
				"--token-ttl",
				"30m",
			],
			{ snapshot: false, onRequest },
		);
		expect(shimReport(stdout).settings).toEqual(
			expectedSettings(GATEWAY, "claude-opus-5-5"),
		);
		const body = credentialPosts(requests)[0].body as {
			expires_at: string;
		};
		const ttl = Date.parse(body.expires_at) - startedAt;
		expect(ttl).toBeGreaterThan(30 * 60_000 - 60_000);
		expect(ttl).toBeLessThan(30 * 60_000 + 60_000);
	});

	test("rejects an unreadable --token-ttl before minting", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await testCliCommand(
			["claude", ...PROJECT, "--token-ttl", "soon"],
			{ snapshot: false, onRequest, code: 1 },
		);
		expect(stderr).toContain(
			"ERROR: --token-ttl must be a number followed by m, h, or d (for example 30m, 12h, 7d); got soon",
		);
		expect(credentialPosts(requests)).toHaveLength(0);
	});

	test("--gateway-url skips the ai_gateway lookup", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stdout } = await testCliCommand(
			["claude", ...PROJECT, "--gateway-url", "http://gw.example:18082/"],
			{ snapshot: false, onRequest },
		);
		expect(shimReport(stdout).settings).toEqual(
			expectedSettings("http://gw.example:18082"),
		);
		expect(gatewayGets(requests)).toHaveLength(0);
		expect(credentialPosts(requests)).toHaveLength(1);
	});

	test("NEON_AI_GATEWAY_BASE_URL skips the ai_gateway lookup", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stdout } = await testCliCommand(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			env: { NEON_AI_GATEWAY_BASE_URL: "http://env-gw.example" },
		});
		expect(shimReport(stdout).settings).toEqual(
			expectedSettings("http://env-gw.example"),
		);
		expect(gatewayGets(requests)).toHaveLength(0);
	});

	test("merges a passthrough --settings JSON, our keys winning", async ({
		testCliCommand,
	}) => {
		const user = {
			apiKeyHelper: "echo mine",
			permissions: { allow: ["Bash(ls:*)"] },
			env: { ANTHROPIC_MODEL: "mine", MY_VAR: "kept" },
		};
		const { stdout } = await testCliCommand(
			[
				"claude",
				...PROJECT,
				"--",
				"--settings",
				JSON.stringify(user),
				"-p",
				"hi",
			],
			{ snapshot: false },
		);
		const report = shimReport(stdout);
		expect(report.argv).toEqual([
			"--settings",
			report.settingsPath,
			"-p",
			"hi",
		]);
		const expected = expectedSettings(GATEWAY);
		expect(report.settings).toEqual({
			...expected,
			permissions: { allow: ["Bash(ls:*)"] },
			env: { MY_VAR: "kept", ...expected.env },
		});
	});

	test("merges a passthrough --settings=<file>", async ({
		testCliCommand,
	}) => {
		const dir = mkdtempSync(join(tmpdir(), "neon-claude-user-settings-"));
		const file = join(dir, "settings.json");
		writeFileSync(file, JSON.stringify({ model: "opus", env: { A: "1" } }));
		const { stdout } = await testCliCommand(
			["claude", ...PROJECT, "--", `--settings=${file}`],
			{ snapshot: false },
		);
		const report = shimReport(stdout);
		expect(report.argv).toEqual(["--settings", report.settingsPath]);
		const expected = expectedSettings(GATEWAY);
		expect(report.settings).toEqual({
			...expected,
			model: "opus",
			env: { A: "1", ...expected.env },
		});
		// The user's own file is left alone.
		expect(existsSync(file)).toBe(true);
	});

	test("an unreadable passthrough --settings fails before minting", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await testCliCommand(
			["claude", ...PROJECT, "--", "--settings", "{not json"],
			{ snapshot: false, onRequest, code: 1 },
		);
		expect(stderr).toContain("ERROR: Could not read --settings {not json:");
		expect(credentialPosts(requests)).toHaveLength(0);
	});

	test("exits with claude's exit code and still revokes", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		await testCliCommand(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 7,
			env: { CLAUDE_SHIM_EXIT: "7" },
		});
		expect(revokes(requests)).toHaveLength(1);
	});

	test("forwards SIGTERM to claude, revokes, and exits 128 + 15", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stdout } = await testCliCommand(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 143,
			env: { CLAUDE_SHIM_KILL_PARENT: "SIGTERM" },
		});
		expect(revokes(requests)).toHaveLength(1);
		expect(existsSync(dirname(shimReport(stdout).settingsPath ?? ""))).toBe(
			false,
		);
	});

	test("warns when the revoke fails", async ({ testCliCommand }) => {
		const { stderr } = await testCliCommand(
			["claude", ...PROJECT, "--branch", "br-revoke-fails-123456"],
			{ snapshot: false },
		);
		expect(stderr).toContain(
			"WARNING: Could not revoke the gateway credential cred-revoke-fails-123; it expires on its own at",
		);
	});

	test("rejects Claude Code older than 2.1.290 before minting", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await testCliCommand(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 1,
			env: { CLAUDE_SHIM_VERSION: "2.1.289" },
		});
		expect(stderr).toContain(
			"ERROR: neon claude needs Claude Code 2.1.290 or newer; found 2.1.289. Update it with: claude update",
		);
		expect(credentialPosts(requests)).toHaveLength(0);
	});

	test("warns and continues when the Claude Code version is unreadable", async ({
		testCliCommand,
	}) => {
		const { stdout, stderr } = await testCliCommand(
			["claude", ...PROJECT],
			{
				snapshot: false,
				env: { CLAUDE_SHIM_VERSION: "nightly" },
			},
		);
		expect(stderr).toMatch(
			/WARNING: Could not read the Claude Code version from `\S+claude --version`; continuing\./,
		);
		expect(shimReport(stdout).tokenPresent).toBe(true);
	});

	test("a missing claude binary is a clear error", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await testCliCommand(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 1,
			env: { PATH: emptyBinDir() },
		});
		expect(stderr).toContain(
			"ERROR: Claude Code (claude) is not on your PATH. Install it from https://docs.claude.com/en/docs/claude-code/setup, or pass --claude-bin <path>.",
		);
		expect(credentialPosts(requests)).toHaveLength(0);
	});

	test("--claude-bin that does not exist is a clear error", async ({
		testCliCommand,
	}) => {
		const missing = join(emptyBinDir(), "claude");
		const { stderr } = await testCliCommand(
			["claude", ...PROJECT, "--claude-bin", missing],
			{ snapshot: false, code: 1 },
		);
		expect(stderr).toContain(
			`ERROR: Could not run Claude Code at ${missing}: ENOENT`,
		);
	});

	test.for([
		[
			"br-gw-unavailable-123456",
			"ERROR: AI Gateway isn't enabled for this organization or branch (br-gw-unavailable-123456).",
		],
		[
			"br-gw-disabled-123456",
			"ERROR: AI Gateway isn't enabled for this organization or branch (br-gw-disabled-123456).",
		],
		[
			"br-gw-missing-123456",
			"ERROR: Branch br-gw-missing-123456 not found in project test.",
		],
	])("ai_gateway on %s maps to an actionable error", async ([
		branch,
		message,
	], { testCliCommand }) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await testCliCommand(
			["claude", ...PROJECT, "--branch", branch],
			{ snapshot: false, onRequest, code: 1 },
		);
		expect(stderr).toContain(message);
		expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
	});
});
