import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished } from "vitest";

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
	gatewayBase: string | null;
	pluginMenu: Record<string, unknown> | null;
	pluginFiles: string[] | null;
	addDirFiles: string[] | null;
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

/** A Claude config dir (CLAUDE_CONFIG_DIR), with a settings.json when given one. */
const claudeConfigDir = (settings?: Record<string, unknown>) => {
	const dir = mkdtempSync(join(tmpdir(), "neon-claude-config-"));
	if (settings) {
		writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	}
	return dir;
};

const NEON_STATUS_LINE_OFF =
	"WARNING: a custom statusLine is set, so the Neon smart routing status line is off; /smart-router still works";

type GatewayRequest = {
	method: string;
	url: string;
	headers: IncomingHttpHeaders;
	body: unknown;
};

/**
 * A fake AI Gateway data plane for `--smart-routing`: a two-model catalog, and a
 * `routes:validate` that answers with `validate`. Closed when the test ends.
 */
const fakeGateway = async (
	validate: (options: unknown[]) => { status: number; body: unknown },
) => {
	const requests: GatewayRequest[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString();
			const body: unknown = text ? JSON.parse(text) : undefined;
			requests.push({
				method: req.method ?? "",
				url: req.url ?? "",
				headers: req.headers,
				body,
			});
			const answer = req.url?.startsWith("/anthropic/v1/models")
				? {
						status: 200,
						body: {
							data: [
								{ id: "claude-haiku-5-5", enabled: true },
								{ id: "gpt-6-2-astra", enabled: true },
							],
							has_more: false,
						},
					}
				: validate(
						(body as { route_options: unknown[] }).route_options,
					);
			res.writeHead(answer.status, {
				"content-type": "application/json",
			});
			res.end(JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	onTestFinished(
		() => new Promise<void>((resolve) => server.close(() => resolve())),
	);
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, requests };
};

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

	describe("--smart-routing", () => {
		test("adds the routing plugin, the /smart-router skill and the status line", async ({
			testCliCommand,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			}));
			const { requests, onRequest } = recorder();
			const { stdout, stderr } = await testCliCommand(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--smart-routing",
					"--router-name",
					"canary",
					"--",
					"-p",
					"hi",
				],
				{
					snapshot: false,
					onRequest,
					env: { CLAUDE_CONFIG_DIR: claudeConfigDir() },
				},
			);
			const report = shimReport(stdout);
			const launchDir = dirname(report.settingsPath ?? "");
			const pluginDir = join(launchDir, "plugin");
			const addDir = join(launchDir, "skill-dir");
			expect(report.argv).toEqual([
				"--settings",
				report.settingsPath,
				"--plugin-dir",
				pluginDir,
				"--add-dir",
				addDir,
				"-p",
				"hi",
			]);
			expect(report.gatewayBase).toBe(gateway.url);
			expect(report.pluginMenu).toMatchObject({
				router_name: "canary",
				options: [
					{
						model: "claude-haiku-5-5",
						agent: "neon-smart-routing:neon-route-claude-haiku-5-5",
					},
					{
						model: "gpt-6-2-astra",
						agent: "neon-smart-routing:neon-route-gpt-6-2-astra",
					},
				],
			});
			expect(report.pluginFiles).toEqual(
				expect.arrayContaining([
					"pricing.json",
					"state.json",
					"scripts/lib.mjs",
					"scripts/smart-router.mjs",
					"scripts/statusline.mjs",
					"skills/smart-router/SKILL.md",
				]),
			);
			expect(report.addDirFiles).toEqual([
				".claude/skills/smart-router/SKILL.md",
			]);
			expect(report.settings).toEqual({
				...expectedSettings(gateway.url),
				statusLine: {
					type: "command",
					command: `node ${join(pluginDir, "scripts/statusline.mjs")}`,
					padding: 0,
					refreshInterval: 2,
				},
			});

			// Discovery and validation ran with the launch's own credential.
			expect(gateway.requests.map((r) => `${r.method} ${r.url}`)).toEqual(
				[
					"GET /anthropic/v1/models?limit=1000",
					"POST /ai-gateway/routing/v1/routes:validate",
				],
			);
			for (const request of gateway.requests) {
				expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
			}
			expect(
				(gateway.requests[1].body as { route_selector: unknown })
					.route_selector,
			).toEqual({
				router_name: "canary",
			});
			expect(stdout).not.toContain(TOKEN);
			expect(stderr).not.toContain(TOKEN);
			expect(stderr).not.toContain("smart routing unavailable");
			expect(stderr).not.toContain("statusLine");

			// The plugin goes with the launch dir, and the credential is revoked.
			expect(existsSync(pluginDir)).toBe(false);
			expect(existsSync(addDir)).toBe(false);
			expect(revokes(requests)).toHaveLength(1);
		});

		test("a passthrough --settings statusLine is kept, with one warning", async ({
			testCliCommand,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			}));
			const mine = { type: "command", command: "my-status" };
			const { stdout, stderr } = await testCliCommand(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--smart-routing",
					"--",
					"--settings",
					JSON.stringify({ statusLine: mine }),
				],
				{
					snapshot: false,
					env: { CLAUDE_CONFIG_DIR: claudeConfigDir() },
				},
			);
			const report = shimReport(stdout);
			expect(report.settings?.statusLine).toEqual(mine);
			expect(report.argv).toContain("--plugin-dir");
			expect(stderr.split(NEON_STATUS_LINE_OFF)).toHaveLength(2);
		});

		test("a statusLine in the user's Claude settings is kept, with one warning", async ({
			testCliCommand,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			}));
			const { stdout, stderr } = await testCliCommand(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--smart-routing",
				],
				{
					snapshot: false,
					env: {
						CLAUDE_CONFIG_DIR: claudeConfigDir({
							statusLine: { type: "command", command: "mine" },
						}),
					},
				},
			);
			const report = shimReport(stdout);
			expect(report.settings).not.toHaveProperty("statusLine");
			expect(report.argv).toContain("--plugin-dir");
			expect(stderr.split(NEON_STATUS_LINE_OFF)).toHaveLength(2);
		});

		test("an unsupported menu warns and launches without the plugin", async ({
			testCliCommand,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: false },
			}));
			const { stdout, stderr } = await testCliCommand(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--smart-routing",
				],
				{ snapshot: false },
			);
			expect(stderr).toContain(
				"WARNING: smart routing unavailable: the router does not support this model list; launching without it",
			);
			const report = shimReport(stdout);
			expect(report.argv).toEqual(["--settings", report.settingsPath]);
			expect(report.gatewayBase).toBeNull();
			expect(report.settings).toEqual(expectedSettings(gateway.url));
		});

		test("routing not available (404) warns and launches without the plugin", async ({
			testCliCommand,
		}) => {
			const gateway = await fakeGateway(() => ({
				status: 404,
				body: { message: "Not Found" },
			}));
			const { stdout, stderr } = await testCliCommand(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--smart-routing",
				],
				{ snapshot: false },
			);
			expect(stderr).toContain(
				"WARNING: smart routing unavailable: smart routing isn't available for this account (HTTP 404); launching without it",
			);
			expect(shimReport(stdout).argv).not.toContain("--plugin-dir");
		});

		test("without the flag, nothing is discovered or added", async ({
			testCliCommand,
		}) => {
			const gateway = await fakeGateway(() => ({
				status: 500,
				body: {},
			}));
			const { stdout, stderr } = await testCliCommand(
				["claude", ...PROJECT, "--gateway-url", gateway.url],
				{
					snapshot: false,
					env: { CLAUDE_CONFIG_DIR: claudeConfigDir() },
				},
			);
			const report = shimReport(stdout);
			expect(report.argv).toEqual(["--settings", report.settingsPath]);
			expect(report.settings).toEqual(expectedSettings(gateway.url));
			expect(report.gatewayBase).toBeNull();
			expect(report.pluginFiles).toBeNull();
			expect(gateway.requests).toHaveLength(0);
			expect(stderr).not.toContain("statusLine");
		});
	});

	test("revokes the credential when the launch dir cannot be created", async ({
		testCliCommand,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await testCliCommand(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 1,
			env: { TMPDIR: join(emptyBinDir(), "missing") },
		});
		expect(stderr).toContain("ENOENT");
		expect(credentialPosts(requests)).toHaveLength(1);
		expect(revokes(requests)).toHaveLength(1);
	});
});
