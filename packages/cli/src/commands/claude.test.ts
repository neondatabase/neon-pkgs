import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished } from "vitest";

import { shellPath } from "../claude/router_scripts";
import {
	test as base,
	type Fixtures,
	type RecordedRequest,
} from "../test_utils/fixtures";

/**
 * An empty managed-settings dir for every launch, unless a test passes its own: this host's
 * real /etc/claude-code would otherwise refuse the launch.
 */
const NO_MANAGED_SETTINGS = mkdtempSync(
	join(tmpdir(), "neon-claude-unmanaged-"),
);
const MANAGED_ENV = "NEON_CLAUDE_MANAGED_SETTINGS_DIR";

const test = base.extend<{ cli: Fixtures["testCliCommand"] }>({
	cli: async ({ testCliCommand }, use) => {
		await use((args, options = {}) =>
			testCliCommand(args, {
				...options,
				env: { [MANAGED_ENV]: NO_MANAGED_SETTINGS, ...options.env },
			}),
		);
	},
});

const PROJECT = ["--project-id", "test"];
const MAIN = "/projects/test/branches/br-main-branch-123456";
const TOKEN = "nt_live_credclaude12_secret";
/** `.invalid` never resolves, so the launch's catalog check stays offline. */
const GATEWAY =
	"https://br-main-branch-123456-api.ai.c-1.us-east-2.aws.neon.invalid";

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
	routingLog: string | null;
	sessionStart: (Record<string, unknown> | null)[] | null;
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

/** The always-on SessionStart guard, written next to the launch's settings file. */
const guardHook = (settingsPath: string | null) => ({
	matcher: "startup|resume|clear|compact",
	hooks: [
		{
			type: "command",
			command: `${shellPath(process.execPath)} ${shellPath(join(dirname(settingsPath ?? ""), "guard", "session-start.mjs"))}`,
			timeout: 10,
		},
	],
});

const expectedSettings = (
	gatewayBase: string,
	settingsPath: string | null,
	model = "claude-sonnet-5-5",
) => ({
	apiKeyHelper: "printenv NEON_CLAUDE_GATEWAY_TOKEN",
	hooks: { SessionStart: [guardHook(settingsPath)] },
	env: {
		ANTHROPIC_BASE_URL: `${gatewayBase}/anthropic`,
		ANTHROPIC_API_KEY: "",
		ANTHROPIC_AUTH_TOKEN: "",
		ANTHROPIC_CUSTOM_HEADERS: "",
		CLAUDE_CODE_USE_BEDROCK: "",
		CLAUDE_CODE_USE_VERTEX: "",
		CLAUDE_CODE_USE_FOUNDRY: "",
		CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
		CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
		CLAUDE_CODE_USE_MANTLE: "",
		CLAUDE_CODE_USE_GATEWAY: "",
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

/** q7: a working dir with no `.claude`, so the real repo's project settings stay out of it. */
const emptyCwd = () => mkdtempSync(join(tmpdir(), "neon-claude-cwd-"));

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

const model = (id: string) => ({ id, enabled: true });

/** The unified `/v1/models` the launch checks: the pinned defaults are all enabled. */
const FULL_CATALOG = {
	status: 200,
	body: {
		data: [
			model("claude-opus-5-5"),
			model("claude-sonnet-5-5"),
			model("claude-haiku-5-5"),
			model("gpt-6-2-astra"),
		],
	},
};

/**
 * A fake AI Gateway data plane: `/v1/models` answers with `catalog`, `/anthropic/v1/models`
 * with a two-model catalog for `--smart-routing`, and `routes:validate` with `validate`.
 * Closed when the test ends.
 */
const fakeGateway = async (
	validate: (options: unknown[]) => { status: number; body: unknown },
	catalog: { status: number; body: unknown } = FULL_CATALOG,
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
			const answer = req.url?.startsWith("/v1/models")
				? catalog
				: req.url?.startsWith("/anthropic/v1/models")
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
							(body as { route_options: unknown[] })
								.route_options,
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
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const startedAt = Date.now();
		const { stdout, stderr } = await cli(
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
		expect(report.settings).toEqual(
			expectedSettings(GATEWAY, report.settingsPath),
		);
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

	test("--model and --token-ttl", async ({ cli }) => {
		const { requests, onRequest } = recorder();
		const startedAt = Date.now();
		const { stdout } = await cli(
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
		const report = shimReport(stdout);
		expect(report.settings).toEqual(
			expectedSettings(GATEWAY, report.settingsPath, "claude-opus-5-5"),
		);
		const body = credentialPosts(requests)[0].body as {
			expires_at: string;
		};
		const ttl = Date.parse(body.expires_at) - startedAt;
		expect(ttl).toBeGreaterThan(30 * 60_000 - 60_000);
		expect(ttl).toBeLessThan(30 * 60_000 + 60_000);
	});

	test("rejects an unreadable --token-ttl before minting", async ({
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await cli(
			["claude", ...PROJECT, "--token-ttl", "soon"],
			{ snapshot: false, onRequest, code: 1 },
		);
		expect(stderr).toContain(
			"ERROR: --token-ttl must be a number followed by m, h, or d (for example 30m, 12h, 7d); got soon",
		);
		expect(credentialPosts(requests)).toHaveLength(0);
	});

	test("--gateway-url skips the ai_gateway lookup", async ({ cli }) => {
		const { requests, onRequest } = recorder();
		const { stdout } = await cli(
			["claude", ...PROJECT, "--gateway-url", "http://gw.example:18082/"],
			{ snapshot: false, onRequest },
		);
		const report = shimReport(stdout);
		expect(report.settings).toEqual(
			expectedSettings("http://gw.example:18082", report.settingsPath),
		);
		expect(gatewayGets(requests)).toHaveLength(0);
		expect(credentialPosts(requests)).toHaveLength(1);
	});

	test("NEON_AI_GATEWAY_BASE_URL skips the ai_gateway lookup", async ({
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const { stdout } = await cli(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			env: { NEON_AI_GATEWAY_BASE_URL: "http://env-gw.example" },
		});
		const report = shimReport(stdout);
		expect(report.settings).toEqual(
			expectedSettings("http://env-gw.example", report.settingsPath),
		);
		expect(gatewayGets(requests)).toHaveLength(0);
	});

	test("merges a passthrough --settings JSON, our keys winning", async ({
		cli,
	}) => {
		const user = {
			apiKeyHelper: "echo mine",
			permissions: { allow: ["Bash(ls:*)"] },
			env: { ANTHROPIC_MODEL: "mine", MY_VAR: "kept" },
		};
		const { stdout } = await cli(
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
		const expected = expectedSettings(GATEWAY, report.settingsPath);
		expect(report.settings).toEqual({
			...expected,
			permissions: { allow: ["Bash(ls:*)"] },
			env: { MY_VAR: "kept", ...expected.env },
		});
	});

	test("merges a passthrough --settings=<file>", async ({ cli }) => {
		const dir = mkdtempSync(join(tmpdir(), "neon-claude-user-settings-"));
		const file = join(dir, "settings.json");
		writeFileSync(file, JSON.stringify({ model: "opus", env: { A: "1" } }));
		const { stdout } = await cli(
			["claude", ...PROJECT, "--", `--settings=${file}`],
			{ snapshot: false },
		);
		const report = shimReport(stdout);
		expect(report.argv).toEqual(["--settings", report.settingsPath]);
		// M1: with no --model, the passthrough settings' own model is the launch model.
		const expected = expectedSettings(GATEWAY, report.settingsPath, "opus");
		expect(report.settings).toEqual({
			...expected,
			model: "opus",
			env: { A: "1", ...expected.env },
		});
		// The user's own file is left alone.
		expect(existsSync(file)).toBe(true);
	});

	test("an unreadable passthrough --settings fails before minting", async ({
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await cli(
			["claude", ...PROJECT, "--", "--settings", "{not json"],
			{ snapshot: false, onRequest, code: 1 },
		);
		expect(stderr).toContain("ERROR: Could not read --settings {not json:");
		expect(credentialPosts(requests)).toHaveLength(0);
	});

	test("exits with claude's exit code and still revokes", async ({ cli }) => {
		const { requests, onRequest } = recorder();
		await cli(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 7,
			env: { CLAUDE_SHIM_EXIT: "7" },
		});
		expect(revokes(requests)).toHaveLength(1);
	});

	test("forwards SIGTERM to claude, revokes, and exits 128 + 15", async ({
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const { stdout } = await cli(["claude", ...PROJECT], {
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

	test("warns when the revoke fails", async ({ cli }) => {
		const { stderr } = await cli(
			["claude", ...PROJECT, "--branch", "br-revoke-fails-123456"],
			{ snapshot: false },
		);
		expect(stderr).toContain(
			"WARNING: Could not revoke the gateway credential cred-revoke-fails-123; it expires on its own at",
		);
	});

	test("rejects Claude Code older than 2.1.290 before minting", async ({
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await cli(["claude", ...PROJECT], {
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
		cli,
	}) => {
		const { stdout, stderr } = await cli(["claude", ...PROJECT], {
			snapshot: false,
			env: { CLAUDE_SHIM_VERSION: "nightly" },
		});
		expect(stderr).toMatch(
			/WARNING: Could not read the Claude Code version from `\S+claude --version`; continuing\./,
		);
		expect(shimReport(stdout).tokenPresent).toBe(true);
	});

	test("a missing claude binary is a clear error", async ({ cli }) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await cli(["claude", ...PROJECT], {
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
		cli,
	}) => {
		const missing = join(emptyBinDir(), "claude");
		const { stderr } = await cli(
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
	], { cli }) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await cli(
			["claude", ...PROJECT, "--branch", branch],
			{ snapshot: false, onRequest, code: 1 },
		);
		expect(stderr).toContain(message);
		expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
	});

	describe("--smart-routing", () => {
		test("adds the routing plugin, the /smart-router skill and the status line", async ({
			cli,
		}) => {
			const neonConfig = mkdtempSync(
				join(tmpdir(), "neon-claude-neon-config-"),
			);
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			}));
			const { requests, onRequest } = recorder();
			const { stdout, stderr } = await cli(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--smart-routing",
					"--router-name",
					"canary",
					"--config-dir",
					neonConfig,
					"--",
					"-p",
					"hi",
				],
				{
					snapshot: false,
					onRequest,
					env: { CLAUDE_CONFIG_DIR: claudeConfigDir() },
					cwd: emptyCwd(),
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
			// M4: the routing log defaults to the neon config dir, set by the launcher.
			expect(report.routingLog).toBe(
				join(neonConfig, "claude-routing.jsonl"),
			);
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
				...expectedSettings(gateway.url, report.settingsPath),
				statusLine: {
					type: "command",
					// I4: the launch's own Node, by absolute path.
					command: `${shellPath(process.execPath)} ${join(pluginDir, "scripts/statusline.mjs")}`,
					padding: 0,
					refreshInterval: 2,
				},
			});

			// The catalog check (I6), then discovery and validation, all with the launch's own
			// credential.
			expect(gateway.requests.map((r) => `${r.method} ${r.url}`)).toEqual(
				[
					"GET /v1/models",
					"GET /anthropic/v1/models?limit=1000",
					"POST /ai-gateway/routing/v1/routes:validate",
				],
			);
			for (const request of gateway.requests) {
				expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
			}
			expect(
				(gateway.requests[2].body as { route_selector: unknown })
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
			cli,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			}));
			const mine = { type: "command", command: "my-status" };
			const { stdout, stderr } = await cli(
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
					cwd: emptyCwd(),
				},
			);
			const report = shimReport(stdout);
			expect(report.settings?.statusLine).toEqual(mine);
			expect(report.argv).toContain("--plugin-dir");
			expect(stderr.split(NEON_STATUS_LINE_OFF)).toHaveLength(2);
		});

		test("a statusLine in the user's Claude settings is kept, with one warning", async ({
			cli,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: true },
			}));
			const { stdout, stderr } = await cli(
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
					cwd: emptyCwd(),
				},
			);
			const report = shimReport(stdout);
			expect(report.settings).not.toHaveProperty("statusLine");
			expect(report.argv).toContain("--plugin-dir");
			expect(stderr.split(NEON_STATUS_LINE_OFF)).toHaveLength(2);
		});

		test("an unsupported menu warns and launches without the plugin", async ({
			cli,
		}) => {
			const gateway = await fakeGateway((options) => ({
				status: 200,
				body: { eligible_route_options: options, is_supported: false },
			}));
			const { stdout, stderr } = await cli(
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
			expect(report.settings).toEqual(
				expectedSettings(gateway.url, report.settingsPath),
			);
		});

		test("routing not available (404) warns and launches without the plugin", async ({
			cli,
		}) => {
			const gateway = await fakeGateway(() => ({
				status: 404,
				body: { message: "Not Found" },
			}));
			const { stdout, stderr } = await cli(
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
			cli,
		}) => {
			const gateway = await fakeGateway(() => ({
				status: 500,
				body: {},
			}));
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, "--gateway-url", gateway.url],
				{
					snapshot: false,
					env: { CLAUDE_CONFIG_DIR: claudeConfigDir() },
					cwd: emptyCwd(),
				},
			);
			const report = shimReport(stdout);
			expect(report.argv).toEqual(["--settings", report.settingsPath]);
			expect(report.settings).toEqual(
				expectedSettings(gateway.url, report.settingsPath),
			);
			expect(report.gatewayBase).toBeNull();
			expect(report.pluginFiles).toBeNull();
			// I6: only the launch's catalog check, which every launch makes.
			expect(gateway.requests.map((r) => `${r.method} ${r.url}`)).toEqual(
				["GET /v1/models"],
			);
			expect(stderr).not.toContain("statusLine");
		});
	});

	test("revokes the credential when the launch dir cannot be created", async ({
		cli,
	}) => {
		const { requests, onRequest } = recorder();
		const { stderr } = await cli(["claude", ...PROJECT], {
			snapshot: false,
			onRequest,
			code: 1,
			env: { TMPDIR: join(emptyBinDir(), "missing") },
		});
		expect(stderr).toContain("ENOENT");
		expect(credentialPosts(requests)).toHaveLength(1);
		expect(revokes(requests)).toHaveLength(1);
	});

	describe("managed settings (C1)", () => {
		const managed = (settings: unknown, dropIn?: unknown) => {
			const dir = mkdtempSync(join(tmpdir(), "neon-claude-managed-"));
			writeFileSync(
				join(dir, "managed-settings.json"),
				JSON.stringify(settings),
			);
			if (dropIn !== undefined) {
				mkdirSync(join(dir, "managed-settings.d"));
				writeFileSync(
					join(dir, "managed-settings.d", "10-gateway.json"),
					JSON.stringify(dropIn),
				);
			}
			return dir;
		};
		const SECRET = "managed-secret-value-123";

		test("refuses before minting when they set a credential or base URL, by key name only", async ({
			cli,
		}) => {
			const dir = managed(
				{ apiKeyHelper: `echo ${SECRET}`, permissions: {} },
				{
					env: {
						ANTHROPIC_BASE_URL: "https://elsewhere.example",
						ANTHROPIC_CUSTOM_HEADERS: `x-auth: ${SECRET}`,
						CLAUDE_CODE_USE_GATEWAY: "1",
					},
				},
			);
			const { requests, onRequest } = recorder();
			const { stdout, stderr } = await cli(["claude", ...PROJECT], {
				snapshot: false,
				onRequest,
				code: 1,
				env: { [MANAGED_ENV]: dir },
			});
			expect(stderr).toContain(
				`ERROR: Claude Code's managed settings on this machine outrank neon claude's launch settings, so requests or the gateway credential could go to another backend: ${join(dir, "managed-settings.json")} sets apiKeyHelper; ${join(dir, "managed-settings.d", "10-gateway.json")} sets env.ANTHROPIC_BASE_URL, env.ANTHROPIC_CUSTOM_HEADERS, env.CLAUDE_CODE_USE_GATEWAY.`,
			);
			expect(stderr).toContain("--allow-managed-settings");
			expect(stderr).not.toContain(SECRET);
			expect(stderr).not.toContain("elsewhere.example");
			expect(stdout).not.toContain("claude-shim");
			expect(credentialPosts(requests)).toHaveLength(0);
		});

		test("--allow-managed-settings warns and launches", async ({ cli }) => {
			const dir = managed({ apiKeyHelper: `echo ${SECRET}` });
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, "--allow-managed-settings"],
				{ snapshot: false, env: { [MANAGED_ENV]: dir } },
			);
			expect(stderr).toContain(
				`WARNING: --allow-managed-settings: Claude Code's managed settings outrank neon claude's, so requests and the gateway credential may not go to the Neon AI Gateway: ${join(dir, "managed-settings.json")} sets apiKeyHelper.`,
			);
			expect(stderr).not.toContain(SECRET);
			expect(shimReport(stdout).tokenPresent).toBe(true);
		});

		test("managed settings without those keys launch", async ({ cli }) => {
			const dir = managed({
				permissions: { deny: ["Bash(rm:*)"] },
				env: { DISABLE_AUTOUPDATER: "1" },
			});
			const { stdout, stderr } = await cli(["claude", ...PROJECT], {
				snapshot: false,
				env: { [MANAGED_ENV]: dir },
			});
			expect(stderr).not.toContain("managed settings");
			expect(shimReport(stdout).tokenPresent).toBe(true);
		});
	});

	describe("SessionStart guard (C1) and the resume hint (T4 g)", () => {
		test("warns in the session when ANTHROPIC_BASE_URL isn't the launch's gateway", async ({
			cli,
		}) => {
			const { stdout } = await cli(
				["claude", ...PROJECT, "--", "-p", "x"],
				{
					snapshot: false,
					env: {
						CLAUDE_SHIM_SESSION_START: "1",
						CLAUDE_SHIM_BASE_URL:
							"https://elsewhere.example/anthropic",
					},
				},
			);
			const [output] = shimReport(stdout).sessionStart ?? [];
			expect(output).toMatchObject({
				systemMessage: expect.stringContaining(
					"is not using this launch's Neon AI Gateway",
				),
				hookSpecificOutput: {
					hookEventName: "SessionStart",
					additionalContext:
						expect.stringContaining("ANTHROPIC_BASE_URL"),
				},
			});
			expect(JSON.stringify(output)).not.toContain("elsewhere.example");
		});

		test("is silent when the base URL is the launch's", async ({ cli }) => {
			const { stdout } = await cli(
				["claude", ...PROJECT, "--", "-p", "x"],
				{
					snapshot: false,
					env: { CLAUDE_SHIM_SESSION_START: "1" },
				},
			);
			expect(shimReport(stdout).sessionStart).toEqual([null]);
		});

		test("keeps a passthrough --settings SessionStart hook next to the guard", async ({
			cli,
		}) => {
			const mine = {
				matcher: "startup",
				hooks: [{ type: "command", command: "true" }],
			};
			const { stdout } = await cli(
				[
					"claude",
					...PROJECT,
					"--",
					"--settings",
					JSON.stringify({
						hooks: { SessionStart: [mine], Stop: [mine] },
					}),
				],
				{ snapshot: false },
			);
			const report = shimReport(stdout);
			expect(report.settings?.hooks).toEqual({
				SessionStart: [mine, guardHook(report.settingsPath)],
				Stop: [mine],
			});
		});

		test("after an interactive session, prints how to resume it on the gateway", async ({
			cli,
		}) => {
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, "--branch", "main"],
				{ snapshot: false, env: { CLAUDE_SHIM_SESSION_START: "1" } },
			);
			expect(`${stdout}${stderr}`).toContain(
				"To resume this session on the Neon AI Gateway: neon claude --project-id test --branch br-main-branch-123456 -- --resume sess-shim",
			);
		});

		test("no resume hint after a -p run", async ({ cli }) => {
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, "--", "-p", "x"],
				{ snapshot: false, env: { CLAUDE_SHIM_SESSION_START: "1" } },
			);
			expect(`${stdout}${stderr}`).not.toContain("--resume");
		});
	});

	describe("arguments (I3, I7, M1)", () => {
		test.for([
			[["--resume", "abc"], "--resume"],
			[["-c"], "-c"],
			[
				["--dangerously-skip-permissions"],
				"--dangerously-skip-permissions",
			],
		])("a Claude Code option before -- is an error: %j", async ([
			args,
			name,
		], { cli }) => {
			const { requests, onRequest } = recorder();
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, ...(args as string[])],
				{ snapshot: false, onRequest, code: 1 },
			);
			expect(stderr).toContain(
				`ERROR: neon claude does not take ${name}. Pass Claude Code arguments after \`--\`, for example: neon claude -- ${name}`,
			);
			expect(stdout).not.toContain("claude-shim");
			expect(credentialPosts(requests)).toHaveLength(0);
		});

		test("positional text is an error that doesn't repeat it", async ({
			cli,
		}) => {
			const { requests, onRequest } = recorder();
			const { stderr } = await cli(
				["claude", ...PROJECT, "fix", "the", "SECRET-PROMPT"],
				{ snapshot: false, onRequest, code: 1 },
			);
			expect(stderr).toContain(
				'ERROR: neon claude takes no positional arguments (got 3). Pass Claude Code arguments after `--`, for example: neon claude -- -p "<prompt>"',
			);
			expect(stderr).not.toContain("SECRET-PROMPT");
			expect(credentialPosts(requests)).toHaveLength(0);
		});

		test("--help hides the preview smart-routing flags, which still work", async ({
			cli,
		}) => {
			const { stdout } = await cli(["claude", "--help"], {
				snapshot: false,
			});
			expect(stdout).toContain("--token-ttl");
			expect(stdout).toContain("--allow-managed-settings");
			expect(stdout).not.toContain("--smart-routing");
			expect(stdout).not.toContain("--router-name");
		});

		test("the passthrough --settings model is the launch model, and --model wins over it", async ({
			cli,
		}) => {
			const settings = JSON.stringify({ model: "claude-opus-5-5" });
			const fromSettings = shimReport(
				(
					await cli(
						["claude", ...PROJECT, "--", "--settings", settings],
						{ snapshot: false },
					)
				).stdout,
			);
			expect(
				(fromSettings.settings?.env as Record<string, string>)
					.ANTHROPIC_MODEL,
			).toBe("claude-opus-5-5");
			const fromFlag = shimReport(
				(
					await cli(
						[
							"claude",
							...PROJECT,
							"--model",
							"claude-haiku-5-5",
							"--",
							"--settings",
							settings,
						],
						{ snapshot: false },
					)
				).stdout,
			);
			expect(
				(fromFlag.settings?.env as Record<string, string>)
					.ANTHROPIC_MODEL,
			).toBe("claude-haiku-5-5");
		});
	});

	describe("the account's models (I6)", () => {
		const withCatalog = (catalog: { status: number; body: unknown }) =>
			fakeGateway(() => ({ status: 500, body: {} }), catalog);

		test("one /v1/models check, and a launch when the models are enabled", async ({
			cli,
		}) => {
			const gateway = await withCatalog(FULL_CATALOG);
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, "--gateway-url", gateway.url],
				{ snapshot: false },
			);
			expect(shimReport(stdout).tokenPresent).toBe(true);
			expect(stderr).not.toContain("WARNING");
			expect(gateway.requests.map((r) => `${r.method} ${r.url}`)).toEqual(
				["GET /v1/models"],
			);
		});

		test("fails and revokes when --model isn't enabled", async ({
			cli,
		}) => {
			const gateway = await withCatalog(FULL_CATALOG);
			const { requests, onRequest } = recorder();
			const { stdout, stderr } = await cli(
				[
					"claude",
					...PROJECT,
					"--gateway-url",
					gateway.url,
					"--model",
					"gpt-9-nope",
				],
				{ snapshot: false, onRequest, code: 1 },
			);
			expect(stderr).toContain(
				"ERROR: The AI Gateway doesn't serve gpt-9-nope to this account, so Claude Code can't start on it. Pick another model with --model, or request access: https://console.neon.tech/app/projects/test/branches/br-main-branch-123456/ai-gateway",
			);
			expect(stdout).not.toContain("claude-shim");
			expect(revokes(requests)).toHaveLength(1);
		});

		test("fails when a pinned /model default isn't enabled", async ({
			cli,
		}) => {
			const gateway = await withCatalog({
				status: 200,
				body: {
					data: [
						model("claude-opus-5-5"),
						model("claude-sonnet-5-5"),
						{ id: "claude-haiku-5-5", enabled: false },
					],
				},
			});
			const { requests, onRequest } = recorder();
			const { stderr } = await cli(
				["claude", ...PROJECT, "--gateway-url", gateway.url],
				{ snapshot: false, onRequest, code: 1 },
			);
			expect(stderr).toContain(
				"ERROR: The AI Gateway doesn't serve claude-haiku-5-5 to this account",
			);
			expect(revokes(requests)).toHaveLength(1);
		});

		test("no enabled model warns with the credits URL, then fails", async ({
			cli,
		}) => {
			const gateway = await withCatalog({
				status: 200,
				body: {
					data: [
						{
							id: "claude-sonnet-5-5",
							enabled: false,
							unavailable_reason: "paid_plan_required",
							recovery_url:
								"https://console.neon.tech/app/billing",
						},
					],
				},
			});
			const { requests, onRequest } = recorder();
			const { stderr } = await cli(
				["claude", ...PROJECT, "--gateway-url", gateway.url],
				{ snapshot: false, onRequest, code: 1 },
			);
			expect(stderr).toContain(
				"WARNING: AI Gateway is enabled, but no models are available to this account until it has AI Gateway credits.",
			);
			expect(stderr).toContain("https://console.neon.tech/app/billing");
			expect(stderr).toContain(
				"ERROR: The AI Gateway doesn't serve claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5 to this account",
			);
			expect(revokes(requests)).toHaveLength(1);
		});

		test("an unreadable catalog stays silent and launches", async ({
			cli,
		}) => {
			const gateway = await withCatalog({ status: 503, body: {} });
			const { stdout, stderr } = await cli(
				["claude", ...PROJECT, "--gateway-url", gateway.url],
				{ snapshot: false },
			);
			expect(stderr).not.toContain("WARNING");
			expect(shimReport(stdout).tokenPresent).toBe(true);
		});
	});

	describe("signals (T4 e)", () => {
		test.for([
			["SIGINT", 130],
			["SIGHUP", 129],
		] as const)("forwards %s to claude, revokes, and exits %i", async ([
			signal,
			code,
		], { cli }) => {
			const { requests, onRequest } = recorder();
			const { stdout } = await cli(["claude", ...PROJECT], {
				snapshot: false,
				onRequest,
				code,
				env: { CLAUDE_SHIM_KILL_PARENT: signal },
			});
			expect(revokes(requests)).toHaveLength(1);
			expect(
				existsSync(dirname(shimReport(stdout).settingsPath ?? "")),
			).toBe(false);
		});

		test("a signal during the mint skips the launch and still revokes", async ({
			cli,
		}) => {
			const branch = "/projects/test/branches/br-slow-mint-123456";
			const marker = `neon-claude-test-${Date.now().toString(16)}`;
			const requests: RecordedRequest[] = [];
			const { stdout } = await cli(
				[
					"claude",
					...PROJECT,
					"--branch",
					"br-slow-mint-123456",
					"--",
					`--${marker}`,
				],
				{
					snapshot: false,
					code: 130,
					onRequest: (request) => {
						requests.push(request);
						// The mock answers the mint 1.5 s late; interrupt the CLI meanwhile.
						if (request.method === "POST") {
							execFileSync("pkill", ["-INT", "-f", marker]);
						}
					},
				},
			);
			expect(stdout).not.toContain("claude-shim");
			expect(credentialPosts(requests, branch)).toHaveLength(1);
			expect(
				requests.filter(
					(r) =>
						r.method === "DELETE" &&
						r.path === `${branch}/credentials/cred-slow-mint-123`,
				),
			).toHaveLength(1);
		});
	});
});
