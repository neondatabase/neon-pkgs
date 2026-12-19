import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordCredentialInputs } from "@neon-internals/cli-core/auth_selection";
import { type IPty, spawn as spawnPty } from "node-pty";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import yargs from "yargs";
import { takeCommandSuccessExtras } from "../analytics.js";
import {
	CLAIMABLE_ACCOUNT_FLAGS,
	CLAIMABLE_ALREADY_LINKED,
	CLAIMABLE_MCP_API_KEY,
	INIT_NEEDS_YES,
	MCP_SCOPED_NEEDS_PROJECT,
	NO_AGENT_SETUP_CONFLICT,
	NO_AGENTS_FALLBACK_STATUS,
	namedAgentsUnavailable,
} from "../init/copy.js";
import type { InitAgentSetup } from "../init/plan.js";
import type { InitConfigFn } from "../init/run.js";
import type { AgentType } from "../mcp/agents.js";
import { SKILLS_MIN_NODE } from "../skills/run.js";
import { test as cliTest } from "../test_utils/fixtures.js";
import { npmEnvForIsolatedHome } from "../test_utils/npm_env.js";
import { startOauthServer } from "../test_utils/oauth_server.js";
import { builder } from "./init.js";
import type { PluginsInstallOutcome } from "./plugins.js";

// A sign-in that init starts must not launch the developer's browser.
vi.mock("open", async () => {
	const { EventEmitter } = await import("node:events");
	return { default: vi.fn(async () => new EventEmitter()) };
});

vi.mock("../analytics.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../analytics.js")>();
	return {
		...actual,
		sendError: vi.fn(),
		trackEvent: vi.fn(),
		closeAnalytics: vi.fn(),
	};
});

const host = "https://console.neon.tech/api/v2";

/**
 * Fake plugins/skills/mcp install functions, injected via `props.operations` instead of a
 * spawned child process. `calls` records every invocation, in order, across all three, so
 * tests can assert on step ordering the same way they used to assert on spawned argv order.
 */
type OperationCall =
	| { kind: "plugins"; options: Record<string, unknown> }
	| { kind: "skills"; options: Record<string, unknown> }
	| { kind: "mcp"; options: Record<string, unknown> };

const makeOperations = () => {
	const calls: OperationCall[] = [];
	const installPlugins = vi.fn(async (options: Record<string, unknown>) => {
		calls.push({ kind: "plugins", options });
		return {
			scope: options.global ? "global" : "project",
			rows: [],
			failed: [] as never[],
		};
	});
	const installSkills = vi.fn(async (options: Record<string, unknown>) => {
		calls.push({ kind: "skills", options });
		return {
			scope: options.global ? "global" : "project",
			agents: (options.agents as string[] | undefined) ?? [],
			rows: [],
			failed: [] as never[],
		};
	});
	const installMcp = vi.fn(async (options: Record<string, unknown>) => {
		calls.push({ kind: "mcp", options });
		return {
			scope: options.project ? "project" : "global",
			rows: [],
			failedAgents: [] as string[],
			url: "https://mcp.neon.tech/mcp",
			auth: options.oauth ? ("oauth" as const) : ("api-key" as const),
		};
	});
	return { installPlugins, installSkills, installMcp, calls };
};

const stepKinds = (ops: ReturnType<typeof makeOperations>): string[] =>
	ops.calls.map((call) => call.kind);

const baseProps = (overrides: Record<string, unknown> = {}) => ({
	apiClient: {} as never,
	apiKey: "test-key",
	apiHost: host,
	output: "table" as const,
	contextFile: "/tmp/does-not-exist/.neon",
	linkProject: vi.fn().mockResolvedValue(undefined),
	initConfig: vi.fn().mockResolvedValue(undefined),
	envPull: vi.fn().mockResolvedValue({ status: "empty" }),
	hasLocalCredentials: () => true,
	detectInstalledAgents: async () => [],
	detectAgent: () => null,
	analytics: false,
	nodeVersion: `v${SKILLS_MIN_NODE}`,
	...overrides,
});

const stdoutText = (spy: { mock: { calls: unknown[][] } }): string =>
	spy.mock.calls.map((call) => String(call[0])).join("");

const waitForPtyText = (
	term: IPty,
	output: () => string,
	text: string,
): Promise<void> =>
	new Promise((resolve, reject) => {
		if (stripAnsi(output()).includes(text)) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			subscription.dispose();
			reject(
				new Error(
					`Timed out waiting for "${text}". Output:\n${stripAnsi(output())}`,
				),
			);
		}, 10_000);
		const subscription = term.onData(() => {
			if (!stripAnsi(output()).includes(text)) {
				return;
			}
			clearTimeout(timer);
			subscription.dispose();
			resolve();
		});
	});

const waitForPtyExit = (term: IPty): Promise<number> =>
	new Promise((resolve) => {
		term.onExit(({ exitCode }) => resolve(exitCode));
	});

const clearCredentialInputs = () =>
	recordCredentialInputs({
		apiKeyFlag: "",
		apiKeyEnv: "",
		profileEnv: "",
		profileFlag: "",
		configDir: "",
	});

const pickSkillsMcp = async (): Promise<InitAgentSetup> => "skills-mcp";

describe("init handler", () => {
	beforeEach(() => {
		vi.stubEnv("CI", "true");
	});

	afterEach(() => {
		takeCommandSuccessExtras();
		clearCredentialInputs();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		vi.resetModules();
	});

	test("empty directory without -y fails before children", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-empty-"));
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(INIT_NEEDS_YES);
		expect(ops.calls).toEqual([]);
	});

	test("a versioned project must link before agent tooling is installed", async () => {
		const { handler } = await import("./init.js");
		const operations = makeOperations();
		const linkProject = vi
			.fn()
			.mockRejectedValue(new Error("Cannot create project"));

		await expect(
			handler(
				baseProps({
					yes: true,
					agent: ["claude-code"],
					skill: ["neon"],
					projectName: "my-app",
					regionId: "aws-us-east-2",
					pgVersion: 18,
					linkProject,
					operations,
				}),
			),
		).rejects.toThrow("Cannot create project");
		expect(linkProject).toHaveBeenCalledWith(
			expect.objectContaining({ pgVersion: 18 }),
		);
		expect(operations.calls).toEqual([]);
	});

	test("existing app without -y fails before children", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-ci-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(INIT_NEEDS_YES);
		expect(ops.calls).toEqual([]);
	});

	test("-y --services data-api hands the linked project to the config step", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-data-api-"));
		writeFileSync(
			join(cwd, ".neon"),
			JSON.stringify({ projectId: "prj-old", branch: "main" }),
		);
		const ops = makeOperations();
		const initConfig = vi.fn().mockResolvedValue(undefined);
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				contextFile: join(cwd, ".neon"),
				initConfig,
				services: ["data-api"],
			}),
		);

		expect(initConfig).toHaveBeenCalledWith(
			expect.objectContaining({
				services: ["data-api"],
				project: expect.objectContaining({
					projectId: "prj-old",
					branch: "main",
				}),
			}),
		);
	});

	test("the config step gets no project to read when data-api is not declared", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-no-data-api-"));
		writeFileSync(
			join(cwd, ".neon"),
			JSON.stringify({ projectId: "prj-old", branch: "main" }),
		);
		const ops = makeOperations();
		const initConfig = vi.fn().mockResolvedValue(undefined);
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				contextFile: join(cwd, ".neon"),
				initConfig,
				services: ["auth"],
			}),
		);

		expect(initConfig).toHaveBeenCalledWith(
			expect.objectContaining({ services: ["auth"] }),
		);
		expect(initConfig.mock.calls[0]?.[0]).not.toHaveProperty("project");
	});

	test("--services search reaches the config step and cli_init_end", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-search-"));
		const ops = makeOperations();
		const initConfig = vi.fn().mockResolvedValue(undefined);
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");
		const { trackEvent } = await import("../analytics.js");
		vi.mocked(trackEvent).mockClear();

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				link: false,
				contextFile: join(cwd, ".neon"),
				initConfig,
				services: ["search"],
				analytics: true,
			}),
		);

		expect(initConfig).toHaveBeenCalledWith(
			expect.objectContaining({ services: ["search"] }),
		);
		expect(
			vi
				.mocked(trackEvent)
				.mock.calls.find((call) => call[0] === "cli_init_end")?.[1],
		).toEqual(expect.objectContaining({ services: ["search"] }));
	});

	test("empty -y is Recommended in place: skills fallback, link, default neon.ts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-empty-y-"));
		const ops = makeOperations();
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				contextFile: join(cwd, ".neon"),
				initConfig,
				linkProject,
			}),
		);

		expect(stepKinds(ops)).toEqual(["skills"]);
		expect(ops.calls[0]?.options).toMatchObject({
			yes: true,
			agents: ["cursor", "codex"],
		});
		expect(ops.calls[0]?.options.global).toBeFalsy();
		expect(linkProject).toHaveBeenCalled();
		expect(initConfig).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd,
				install: true,
				services: ["postgres"],
			}),
		);
		expect(stdoutText(stdout)).toContain(
			"No coding agents detected. Installing the default Neon skills",
		);
		expect(stdoutText(stdout)).toContain("in this directory");
		expect(stdoutText(stdout)).not.toContain("user scope");
		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "empty-skip",
			agent_setup: "skills",
			tooling_installed: ["skills"],
		});
	});

	test("--services postgres writes the starter neon.ts through config init", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-services-"));
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { initCmd } = await import("./config.js");
		const { renderNeonConfig } = await import("../config_template.js");
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				services: ["postgres"],
				contextFile: join(cwd, ".neon"),
				initConfig: async (input: {
					cwd: string;
					services?: readonly string[];
				}) =>
					initCmd({
						cwd: input.cwd,
						install: false,
						silent: true,
						...(input.services ? { services: input.services } : {}),
					}),
			}),
		);

		expect(readFileSync(join(cwd, "neon.ts"), "utf8")).toBe(
			renderNeonConfig([]),
		);
	});

	test("--services realtime writes preview.realtime to neon.ts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-realtime-"));
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { initCmd } = await import("./config.js");
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				services: ["realtime"],
				contextFile: join(cwd, ".neon"),
				initConfig: async (input: {
					cwd: string;
					services?: readonly string[];
				}) =>
					initCmd({
						cwd: input.cwd,
						install: false,
						silent: true,
						...(input.services ? { services: input.services } : {}),
					}),
			}),
		);

		expect(readFileSync(join(cwd, "neon.ts"), "utf8")).toContain(
			"preview: {\n    realtime: true,",
		);
	});

	test("empty -y without auth skips link and prints the next step", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-empty-unauth-"));
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				contextFile: join(cwd, ".neon"),
				linkProject,
				hasLocalCredentials: () => false,
			}),
		);

		expect(linkProject).not.toHaveBeenCalled();
		const out = stdoutText(stdout);
		expect(out).toContain("Neon setup needs a next step.");
		expect(out).toContain("https://neon.com/signup");
		expect(out).toContain("Set NEON_API_KEY to an API key from");
		expect(out).toMatch(/neon link/);
		expect(out).toMatch(/neon claim create/);
	});

	test("-y with --project-name and --region-id but no auth keeps both in link and claim create", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-region-unauth-"));
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				projectName: "my app",
				regionId: "aws-eu-central-1",
				contextFile: ".neon",
				linkProject,
				hasLocalCredentials: () => false,
			}),
		);

		expect(linkProject).not.toHaveBeenCalled();
		const out = stdoutText(stdout);
		expect(out).toContain(
			"neon link --project-name 'my app' --region-id aws-eu-central-1\n",
		);
		expect(out).toContain(
			"neon claim create --project-name 'my app' --region-id aws-eu-central-1\n",
		);
	});

	test("claim create carries init's --context-file and --config-dir but not --profile", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-flags-"));
		const configDir = join(cwd, "neon-config");
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				regionId: "aws-eu-central-1",
				contextFile: ".neon-work",
				configDir,
				profile: "work",
				hasLocalCredentials: () => false,
			}),
		);

		expect(stdoutText(stdout)).toContain(
			`neon claim create --region-id aws-eu-central-1 --context-file .neon-work --config-dir ${configDir}\n`,
		);
	});

	test("-y with --org-id but no auth leaves out claim create, which takes no account", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-org-unauth-"));
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				orgId: "org-example",
				projectName: "app",
				regionId: "aws-eu-central-1",
				contextFile: ".neon",
				hasLocalCredentials: () => false,
			}),
		);

		const out = stdoutText(stdout);
		expect(out).toContain(
			"neon link --org-id org-example --project-name app --region-id aws-eu-central-1\n",
		);
		expect(out).not.toMatch(/claim create/);
	});

	test("the saved-key step names the profile NEON_PROFILE selects", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-env-profile-"));
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.stubEnv("NEON_PROFILE", "work");
		const { handler } = await import("./init.js");

		try {
			await handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					yes: true,
					contextFile: join(cwd, ".neon"),
					linkProject: vi.fn().mockResolvedValue(undefined),
					hasLocalCredentials: () => false,
				}),
			);
		} finally {
			vi.unstubAllEnvs();
		}

		expect(stdoutText(stdout)).toContain(
			'echo "$KEY" | neon profile create work --api-key -',
		);
	});

	test("Custom -y unanswered project setup skips link when unauthenticated", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-custom-unauth-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				agentSetup: false,
				config: false,
				linkProject,
				hasLocalCredentials: () => false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(linkProject).not.toHaveBeenCalled();
		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "existing",
			agent_setup: "skip",
			tooling_installed: [],
		});
	});

	test("-y with org, project, and branch but no credentials writes .neon offline and neon.ts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-offline-pin-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				orgId: "org-example",
				projectId: "prj-example",
				branch: "br-example",
				services: ["auth"],
				linkProject,
				initConfig,
				envPull,
				hasLocalCredentials: () => false,
				detectProjectAgents: () => ["cursor"],
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(stepKinds(ops)).toEqual(["plugins"]);
		expect(linkProject).not.toHaveBeenCalled();
		expect(envPull).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(join(cwd, ".neon"), "utf8"))).toEqual({
			orgId: "org-example",
			projectId: "prj-example",
			branch: "br-example",
		});
		expect(initConfig).toHaveBeenCalledWith(
			expect.objectContaining({ cwd, services: ["auth"] }),
		);
		const out = stdoutText(stdout);
		expect(out).toContain("Neon setup needs a next step.");
		expect(out).toMatch(/Project\s+linked, not verified/);
		expect(out).toContain("Set NEON_API_KEY to an API key from");
		expect(out).toMatch(/neon deploy/);
		expect(out).not.toMatch(/neon link/);
		expect(out).not.toMatch(/claim create/);
	});

	describe("when an agent setup step fails", () => {
		const timedOut =
			"plugins CLI timed out after 120 seconds:\nplugins banner";
		const failingPlugins = (
			ops: ReturnType<typeof makeOperations>,
			agents: AgentType[],
		) =>
			vi.fn(
				async (
					options: Record<string, unknown>,
				): Promise<PluginsInstallOutcome> => {
					ops.calls.push({ kind: "plugins", options });
					return {
						rows: agents.map((agent) => ({
							scope: "user",
							plugin: "neon-postgres",
							agent,
							status: "failed",
							error: "plugins CLI failed",
						})),
						failed: [{ agents, message: timedOut }],
					};
				},
			);
		const initEnd = async () => {
			const { trackEvent } = await import("../analytics.js");
			return vi
				.mocked(trackEvent)
				.mock.calls.find((call) => call[0] === "cli_init_end")?.[1];
		};

		test("signed out with org, project, branch, and services still writes .neon and neon.ts", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-plugin-fails-pin-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			const initConfig = vi.fn().mockResolvedValue(undefined);
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await expect(
				handler(
					baseProps({
						cwd,
						operations: {
							...ops,
							installPlugins: failingPlugins(ops, ["cursor"]),
						},
						yes: true,
						orgId: "org-example",
						projectId: "prj-example",
						branch: "br-example",
						services: ["postgres"],
						initConfig,
						analytics: true,
						hasLocalCredentials: () => false,
						detectProjectAgents: () => ["cursor"],
						contextFile: join(cwd, ".neon"),
					}),
				),
			).rejects.toThrow(/plugins CLI timed out after 120 seconds/);

			expect(
				JSON.parse(readFileSync(join(cwd, ".neon"), "utf8")),
			).toEqual({
				orgId: "org-example",
				projectId: "prj-example",
				branch: "br-example",
			});
			expect(initConfig).toHaveBeenCalledWith(
				expect.objectContaining({ cwd, services: ["postgres"] }),
			);
			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup failed.");
			expect(out).toMatch(/Agents\s+not installed/);
			expect(out).toMatch(/Project\s+linked, not verified/);
			expect(out).toMatch(/Config\s+neon\.ts created/);
			expect(out).toContain(
				"The Neon plugin was not installed. Retry with:",
			);
			expect(out).toContain("neon plugins -y --agent cursor");
			expect(out).toContain("Set NEON_API_KEY to an API key from");
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "error",
					link: "linked",
					config: "created",
					agents_installed: [],
					tooling_installed: [],
					error_step: "plugins",
					error_code: "PLUGINS_CLI_FAILED",
					error_message: expect.stringMatching(
						/^plugins CLI timed out after 120 seconds:\nplugins banner\nRetry with: neon plugins/,
					),
					error_steps: ["plugins"],
				}),
			);
		});

		test("a coding agent's failed sign-in under -y reports the link step and skips linking", async () => {
			vi.stubEnv("CI", "");
			vi.stubEnv("CURSOR_AGENT", "1");
			// Linux without a display, or an SSH session, would rule the sign-in out.
			vi.stubEnv("DISPLAY", ":0");
			vi.stubEnv("SSH_CONNECTION", "");
			vi.stubEnv("SSH_CLIENT", "");
			vi.stubEnv("SSH_TTY", "");
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-agent-signin-"));
			const linkProject = vi.fn().mockResolvedValue(undefined);
			vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await expect(
				handler(
					baseProps({
						cwd,
						yes: true,
						agentSetup: false,
						config: false,
						linkProject,
						analytics: true,
						hasLocalCredentials: () => false,
						configDir: join(cwd, "creds"),
						contextFile: join(cwd, ".neon"),
						oauthHost: "http://127.0.0.1:1",
					}),
				),
			).rejects.toThrow();

			expect(linkProject).not.toHaveBeenCalled();
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "error",
					link: "skipped",
					error_step: "link",
					error_code: "NETWORK_ERROR",
					error_steps: ["link"],
				}),
			);
		});

		test("a coding agent's sign-in that nobody approves in time leaves -y signed out, with next steps", async () => {
			vi.stubEnv("CI", "");
			vi.stubEnv("CURSOR_AGENT", "1");
			vi.stubEnv("DISPLAY", ":0");
			vi.stubEnv("SSH_CONNECTION", "");
			vi.stubEnv("SSH_CLIENT", "");
			vi.stubEnv("SSH_TTY", "");
			const oauth = await startOauthServer();
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-agent-timeout-"));
			const linkProject = vi.fn().mockResolvedValue(undefined);
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			try {
				await handler(
					baseProps({
						cwd,
						yes: true,
						agentSetup: false,
						config: false,
						linkProject,
						analytics: true,
						hasLocalCredentials: () => false,
						configDir: join(cwd, "creds"),
						contextFile: join(cwd, ".neon"),
						oauthHost: `http://localhost:${oauth.address().port}`,
						clientId: "test-client",
						allowUnsafeTls: true,
						signInTimeoutSeconds: 2,
					}),
				);
			} finally {
				await oauth.stop();
			}

			expect(linkProject).not.toHaveBeenCalled();
			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup needs a next step.");
			expect(out).toContain(
				"The browser sign-in was not approved within 2 seconds.",
			);
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "pending",
					link: "skipped",
					error_step: "link",
					error_code: "AUTH_TIMEOUT",
				}),
			);
		});

		test("a coding agent's sign-in under -y starts before the tooling installs", async () => {
			vi.stubEnv("CI", "");
			vi.stubEnv("CURSOR_AGENT", "1");
			vi.stubEnv("DISPLAY", ":0");
			vi.stubEnv("SSH_CONNECTION", "");
			vi.stubEnv("SSH_CLIENT", "");
			vi.stubEnv("SSH_TTY", "");
			const oauth = await startOauthServer();
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-agent-early-"));
			vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const { log } = await import("../log.js");
			const info = vi.spyOn(log, "info");
			const ops = makeOperations();
			// Resolves only once the sign-in prompt is out, so a sign-in that waited for the
			// tooling would never start.
			const installSkills = vi.fn(
				async (options: Record<string, unknown>) => {
					await vi.waitFor(
						() =>
							expect(
								info.mock.calls.some((call) =>
									String(call[0]).includes("Auth Url:"),
								),
							).toBe(true),
						{ timeout: 5_000 },
					);
					return ops.installSkills(options);
				},
			);
			const { handler } = await import("./init.js");

			try {
				await handler(
					baseProps({
						cwd,
						yes: true,
						config: false,
						operations: { ...ops, installSkills },
						hasLocalCredentials: () => false,
						configDir: join(cwd, "creds"),
						contextFile: join(cwd, ".neon"),
						oauthHost: `http://localhost:${oauth.address().port}`,
						clientId: "test-client",
						allowUnsafeTls: true,
						signInTimeoutSeconds: 2,
					}),
				);
			} finally {
				await oauth.stop();
			}

			expect(installSkills).toHaveBeenCalled();
		});

		describe("without git", () => {
			/**
			 * A PATH whose only commands are an `npm` that answers the release-age lookup and an
			 * `npx` that fails like the skills CLI when it cannot clone.
			 */
			const pathWithoutGit = (): string => {
				const bin = mkdtempSync(
					join(tmpdir(), "neon-init-no-git-bin-"),
				);
				writeFileSync(
					join(bin, "npm"),
					[
						"#!/bin/sh",
						"printf 'npm-version=10.9.4\\noffline=false\\nbefore=null\\nmin-release-age=null\\n'",
						"",
					].join("\n"),
				);
				chmodSync(join(bin, "npm"), 0o755);
				writeFileSync(
					join(bin, "npx"),
					[
						"#!/bin/sh",
						`echo "[SKILLS_GIT_CLONE_FAILED] Failed to clone https://github.com/neondatabase/agent-skills.git: Error: spawn git ENOENT"`,
						"exit 1",
						"",
					].join("\n"),
				);
				chmodSync(join(bin, "npx"), 0o755);
				return bin;
			};

			test("names Git in each retry and prints an MCP setup that needs no Git", async () => {
				const cwd = mkdtempSync(join(tmpdir(), "neon-init-no-git-"));
				writeFileSync(join(cwd, "package.json"), "{}\n");
				vi.stubEnv("PATH", pathWithoutGit());
				const ops = makeOperations();
				const stdout = vi
					.spyOn(process.stdout, "write")
					.mockReturnValue(true);
				const { handler } = await import("./init.js");
				const { trackEvent } = await import("../analytics.js");
				vi.mocked(trackEvent).mockClear();

				await expect(
					handler(
						baseProps({
							cwd,
							operations: { installMcp: ops.installMcp },
							yes: true,
							orgId: "org-example",
							projectId: "prj-example",
							branch: "br-example",
							services: ["postgres"],
							analytics: true,
							hasLocalCredentials: () => false,
							detectProjectAgents: () => ["vscode", "opencode"],
							contextFile: join(cwd, ".neon"),
						}),
					),
				).rejects.toThrow(
					'Installing the Neon plugin needs Git, and "git" was not found on PATH.',
				);

				expect(existsSync(join(cwd, ".neon"))).toBe(true);
				const out = stdoutText(stdout);
				expect(out).toContain(
					"The Neon plugin was not installed because Git is missing or does not run. Set up Git, then retry with:\n  neon plugins -y --agent vscode",
				);
				expect(out).toContain(
					"Neon skills were not installed because Git is missing or does not run. Set up Git, then retry with:\n  neon skills -y --global --agent opencode",
				);
				expect(out).toContain(
					"Without Git, configure only the Neon MCP server:\n  neon mcp -y --oauth --agent vscode",
				);
				expect(await initEnd()).toEqual(
					expect.objectContaining({
						outcome: "error",
						link: "linked",
						tooling_installed: ["mcp"],
						error_step: "plugins",
						error_code: "GIT_NOT_FOUND",
						error_steps: ["plugins", "skills"],
					}),
				);
			});

			test("a skills-only setup fails with the Git sentence instead of the skills CLI output", async () => {
				const cwd = mkdtempSync(
					join(tmpdir(), "neon-init-no-git-skills-"),
				);
				writeFileSync(join(cwd, "package.json"), "{}\n");
				vi.stubEnv("PATH", pathWithoutGit());
				const ops = makeOperations();
				const stdout = vi
					.spyOn(process.stdout, "write")
					.mockReturnValue(true);
				const { handler } = await import("./init.js");
				const { trackEvent } = await import("../analytics.js");
				vi.mocked(trackEvent).mockClear();

				const error = await handler(
					baseProps({
						cwd,
						operations: { installMcp: ops.installMcp },
						yes: true,
						orgId: "org-example",
						projectId: "prj-example",
						branch: "br-example",
						services: ["postgres"],
						analytics: true,
						hasLocalCredentials: () => false,
						detectProjectAgents: () => ["opencode"],
						contextFile: join(cwd, ".neon"),
					}),
				).catch((thrown: unknown) => thrown);

				expect(error).toBeInstanceOf(Error);
				const message = error instanceof Error ? error.message : "";
				expect(message).toMatch(
					/^Downloading Neon skills needs Git, and "git" was not found on PATH\. .*\nRetry with: neon skills /,
				);
				expect(message).not.toMatch(/ENOENT|SKILLS_GIT/);
				const out = stdoutText(stdout);
				expect(out).toContain(
					"Neon skills were not installed because Git is missing or does not run. Set up Git, then retry with:\n  neon skills -y --global --agent opencode",
				);
				expect(out).not.toContain("Without Git");
				expect(await initEnd()).toEqual(
					expect.objectContaining({
						outcome: "error",
						tooling_installed: ["mcp"],
						error_step: "skills",
						error_code: "GIT_NOT_FOUND",
						error_message: message,
					}),
				);
			});

			test("offers no MCP command to a plugin agent that cannot take the remote server", async () => {
				const cwd = mkdtempSync(
					join(tmpdir(), "neon-init-no-git-desktop-"),
				);
				writeFileSync(join(cwd, "package.json"), "{}\n");
				vi.stubEnv("PATH", pathWithoutGit());
				const stdout = vi
					.spyOn(process.stdout, "write")
					.mockReturnValue(true);
				const { handler } = await import("./init.js");

				await expect(
					handler(
						baseProps({
							cwd,
							operations: {},
							yes: true,
							config: false,
							agent: ["claude-desktop"],
							contextFile: join(cwd, ".neon"),
						}),
					),
				).rejects.toThrow(/needs Git/);

				const out = stdoutText(stdout);
				expect(out).toContain(
					"The Neon plugin was not installed because Git is missing or does not run. Set up Git, then retry with:\n  neon plugins -y --agent claude-desktop",
				);
				expect(out).not.toContain("Without Git");
				expect(out).not.toContain("neon mcp");
			});
		});

		test("a failed plugin does not skip skills and MCP for the other agents", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-plugin-fails-mixed-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			const linkProject = vi.fn().mockResolvedValue(undefined);
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await expect(
				handler(
					baseProps({
						cwd,
						operations: {
							...ops,
							installPlugins: failingPlugins(ops, ["cursor"]),
						},
						yes: true,
						config: false,
						linkProject,
						analytics: true,
						contextFile: join(cwd, ".neon"),
						detectProjectAgents: () => ["cursor", "opencode"],
					}),
				),
			).rejects.toThrow(/plugins CLI timed out/);

			expect(stepKinds(ops)).toEqual(["plugins", "skills", "mcp"]);
			expect(linkProject).toHaveBeenCalled();
			const out = stdoutText(stdout);
			expect(out).toMatch(/Agents\s+skills and MCP: opencode/);
			expect(out).not.toMatch(/Agents\s+[^\n]*plugin/);
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "error",
					link: "linked",
					agents_installed: ["opencode"],
					tooling_installed: ["skills", "mcp"],
					error_step: "plugins",
				}),
			);
		});

		test("a later failure is the one reported, and the plugin retry is still named", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-plugin-then-env-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			const { NeonApiError } = await import("../api.js");
			const envPull = vi
				.fn()
				.mockRejectedValue(
					new NeonApiError("timeout", { code: "ECONNABORTED" }),
				);
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await expect(
				handler(
					baseProps({
						cwd,
						operations: {
							...ops,
							installPlugins: failingPlugins(ops, ["cursor"]),
						},
						yes: true,
						envPull,
						linkProject: vi.fn(async () => {
							writeFileSync(
								join(cwd, ".neon"),
								JSON.stringify({
									projectId: "prj-example",
									branch: "main",
								}),
							);
						}),
						analytics: true,
						contextFile: join(cwd, ".neon"),
						detectProjectAgents: () => ["cursor"],
					}),
				),
			).rejects.toThrow("timeout");

			const out = stdoutText(stdout);
			expect(out).toContain(
				"The Neon plugin was not installed. Retry with:",
			);
			expect(out).toContain("neon plugins -y --agent cursor");
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "error",
					error_step: "env_pull",
					error_code: "REQUEST_TIMEOUT",
					error_message: "timeout",
					error_steps: ["plugins", "env_pull"],
				}),
			);
		});

		test("a link failure after a plugin failure still names the plugin retry", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-plugin-then-link-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");

			await expect(
				handler(
					baseProps({
						cwd,
						operations: {
							...ops,
							installPlugins: failingPlugins(ops, ["cursor"]),
						},
						yes: true,
						linkProject: vi
							.fn()
							.mockRejectedValue(new Error("link failed")),
						contextFile: join(cwd, ".neon"),
						detectProjectAgents: () => ["cursor"],
					}),
				),
			).rejects.toThrow("link failed");

			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup failed.");
			expect(out).toContain(
				"The Neon plugin was not installed. Retry with:",
			);
			expect(out).toContain("neon plugins -y --agent cursor");
		});

		test("a link failure is recorded as the link step", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-link-step-"));
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await expect(
				handler(
					baseProps({
						cwd,
						operations: makeOperations(),
						yes: true,
						linkProject: vi
							.fn()
							.mockRejectedValue(new Error("link failed")),
						analytics: true,
						contextFile: join(cwd, ".neon"),
						detectProjectAgents: () => ["cursor"],
					}),
				),
			).rejects.toThrow("link failed");

			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "error",
					agents_installed: ["cursor"],
					tooling_installed: ["plugins"],
					error_step: "link",
					error_message: "link failed",
					error_steps: ["link"],
				}),
			);
		});
	});

	describe("on a Node.js older than the skills CLI needs", () => {
		const oldNode = "v22.15.1";
		const nodeLine = `Neon skills need Node.js ${SKILLS_MIN_NODE} or newer, and this is Node.js 22.15.1. Upgrade Node.js, then install them:`;
		const initEnd = async () => {
			const { trackEvent } = await import("../analytics.js");
			return vi
				.mocked(trackEvent)
				.mock.calls.find((call) => call[0] === "cli_init_end")?.[1];
		};

		test("-y skips skills, finishes the other steps, and names the upgrade and the skills command", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-old-node-"));
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			const initConfig = vi.fn().mockResolvedValue(undefined);
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					orgId: "org-example",
					projectId: "prj-example",
					branch: "br-example",
					services: ["postgres"],
					initConfig,
					analytics: true,
					hasLocalCredentials: () => false,
					detectProjectAgents: () => ["cursor", "opencode"],
					contextFile: join(cwd, ".neon"),
					nodeVersion: oldNode,
				}),
			);

			expect(stepKinds(ops)).toEqual(["plugins", "mcp"]);
			expect(initConfig).toHaveBeenCalled();
			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup needs a next step.");
			expect(out).not.toContain("Neon setup failed.");
			expect(out).toMatch(/Agents\s+Neon plugin: cursor; MCP: opencode/);
			expect(out).toContain(
				`${nodeLine}\n  neon skills -y --global --agent opencode`,
			);
			expect(out).not.toContain("Neon skills were not installed.");
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "pending",
					agent_setup: "mixed",
					tooling_installed: ["plugins", "mcp"],
					error_step: "skills",
					error_code: "NODE_VERSION_UNSUPPORTED",
					error_message: expect.stringContaining(
						"This process is Node.js 22.15.1.",
					),
					error_steps: ["skills"],
				}),
			);
		});

		test("-y with no agents detected installs nothing and still exits cleanly", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-old-node-empty-"),
			);
			const ops = makeOperations();
			const linkProject = vi.fn().mockResolvedValue(undefined);
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");

			await handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					linkProject,
					contextFile: join(cwd, ".neon"),
					nodeVersion: "v20.19.0",
				}),
			);

			expect(stepKinds(ops)).toEqual([]);
			expect(linkProject).toHaveBeenCalled();
			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup needs a next step.");
			expect(out).toMatch(/Agents\s+not installed/);
			expect(out).toContain("and this is Node.js 20.19.0.");
			expect(out).toContain(
				"neon skills -y --agent cursor --agent codex",
			);
		});

		test("-y --no-link --no-config still ends as a next step", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-old-node-nolink-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");

			await handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					yes: true,
					link: false,
					config: false,
					detectProjectAgents: () => ["opencode"],
					contextFile: join(cwd, ".neon"),
					nodeVersion: oldNode,
				}),
			);

			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup needs a next step.");
			expect(out).toContain(nodeLine);
		});

		test("-y --claimable skips skills like Recommended", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-old-node-claim-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			const createClaimable = vi.fn().mockResolvedValue(undefined);
			vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const { handler } = await import("./init.js");

			await handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					claimable: true,
					config: false,
					hasLocalCredentials: () => false,
					createClaimable,
					detectProjectAgents: () => ["opencode"],
					contextFile: join(cwd, ".neon"),
					nodeVersion: oldNode,
				}),
			);

			expect(stepKinds(ops)).toEqual(["mcp"]);
			expect(createClaimable).toHaveBeenCalled();
		});

		test("-y --skill still runs the skills step the user asked for", async () => {
			const cwd = mkdtempSync(
				join(tmpdir(), "neon-init-old-node-skill-"),
			);
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const ops = makeOperations();
			vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const { handler } = await import("./init.js");

			await handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					skill: ["neon"],
					agent: ["cursor"],
					link: false,
					config: false,
					contextFile: join(cwd, ".neon"),
					nodeVersion: oldNode,
				}),
			);

			expect(stepKinds(ops)).toEqual(["skills"]);
		});

		test("a later failure is reported, and the skills next step is still named", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-old-node-link-"));
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();

			await expect(
				handler(
					baseProps({
						cwd,
						operations: makeOperations(),
						yes: true,
						linkProject: vi
							.fn()
							.mockRejectedValue(new Error("link failed")),
						analytics: true,
						detectProjectAgents: () => ["opencode"],
						contextFile: join(cwd, ".neon"),
						nodeVersion: oldNode,
					}),
				),
			).rejects.toThrow("link failed");

			const out = stdoutText(stdout);
			expect(out).toContain("Neon setup failed.");
			expect(out).toContain(nodeLine);
			expect(await initEnd()).toEqual(
				expect.objectContaining({
					outcome: "error",
					error_step: "link",
					error_steps: ["skills", "link"],
				}),
			);
		});
	});

	test.each([
		{ name: "with an existing pin", existing: true },
		{ name: "in an empty directory", existing: false },
	])("a deferred link defers project-scoped MCP $name", async ({
		existing,
	}) => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-deferred-mcp-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const pin = { projectId: "prj-old", branch: "main" };
		if (existing) {
			writeFileSync(join(cwd, ".neon"), JSON.stringify(pin));
		}
		const ops = makeOperations();
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				projectId: "prj-new",
				mcpProjectScoped: true,
				mcpAuth: "oauth",
				agent: ["mcporter"],
				initConfig,
				hasLocalCredentials: () => false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(ops.installMcp).not.toHaveBeenCalled();
		expect(initConfig).toHaveBeenCalled();
		if (existing) {
			expect(
				JSON.parse(readFileSync(join(cwd, ".neon"), "utf8")),
			).toEqual(pin);
		}
		const out = stdoutText(stdout);
		expect(out).toMatch(/Agents\s+skipped/);
		expect(out).toContain("link --project-id prj-new");
		expect(out).toContain(
			"mcp -y --project-id prj-new --agent mcporter --oauth",
		);
		expect(takeCommandSuccessExtras()).toMatchObject({
			tooling_installed: [],
		});
	});

	test("an offline pin with only Postgres names env pull as the step after login", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-offline-pg-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				agentSetup: false,
				orgId: "org-example",
				projectId: "prj-example",
				branch: "main",
				hasLocalCredentials: () => false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		const out = stdoutText(stdout);
		expect(out).toContain("Then pull the branch's environment variables:");
		expect(out).toMatch(/neon env pull/);
	});

	test("an offline pin with an existing neon.ts does not name env pull as the next step", async () => {
		const cwd = mkdtempSync(
			join(tmpdir(), "neon-init-yes-offline-existing-"),
		);
		writeFileSync(join(cwd, "package.json"), "{}\n");
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				agentSetup: false,
				config: false,
				orgId: "org-example",
				projectId: "prj-example",
				branch: "main",
				hasLocalCredentials: () => false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		const out = stdoutText(stdout);
		expect(out).toContain("Set NEON_API_KEY to an API key from");
		expect(out).not.toContain(
			"Then pull the branch's environment variables:",
		);
	});

	test("-y with --project-id and no credentials keeps an existing pin and does not pull env", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-relink-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		writeFileSync(
			join(cwd, ".neon-work"),
			JSON.stringify({ projectId: "prj-old", branch: "main" }),
		);
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				yes: true,
				agentSetup: false,
				projectId: "prj-new",
				profile: "work",
				configDir: join(cwd, "creds"),
				contextFile: ".neon-work",
				linkProject,
				envPull,
				hasLocalCredentials: () => false,
			}),
		);

		expect(linkProject).not.toHaveBeenCalled();
		expect(envPull).not.toHaveBeenCalled();
		expect(
			JSON.parse(readFileSync(join(cwd, ".neon-work"), "utf8")),
		).toEqual({ projectId: "prj-old", branch: "main" });
		const out = stdoutText(stdout);
		expect(out).toContain(
			`profile create work --api-key - --config-dir ${join(cwd, "creds")}`,
		);
		expect(out).toContain(
			`link --project-id prj-new --context-file .neon-work --profile work --config-dir ${join(cwd, "creds")}`,
		);
	});

	test("Recommended configures MCP with OAuth when the credential cannot mint, then links", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-fallback-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { CannotMintApiKeyError } = await import("../mcp/mint.js");
		const fallbackMcp = ops.installMcp.getMockImplementation();
		ops.installMcp.mockImplementation(async (options) => {
			if (options.oauth !== true) {
				throw new CannotMintApiKeyError();
			}
			return fallbackMcp?.(options) as never;
		});
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const warning = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				projectId: "prj-example",
				linkProject,
				initConfig,
				detectProjectAgents: () => ["cursor", "opencode"],
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(ops.installMcp).toHaveBeenCalledTimes(2);
		expect(ops.installMcp.mock.calls[1]?.[0]).toMatchObject({
			oauth: true,
			agent: ["opencode"],
		});
		expect(stdoutText(warning)).toContain(
			"cannot mint an API key for the Neon MCP server",
		);
		expect(linkProject).toHaveBeenCalled();
		expect(initConfig).toHaveBeenCalled();
		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "existing",
			agent_setup: "mixed",
			tooling_installed: ["plugins", "skills", "mcp"],
		});
	});

	test("--mcp-auth api-key finishes the other steps, then reports the mint failure", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-no-fallback-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { CannotMintApiKeyError } = await import("../mcp/mint.js");
		ops.installMcp.mockRejectedValue(new CannotMintApiKeyError());
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");
		const { trackEvent } = await import("../analytics.js");
		vi.mocked(trackEvent).mockClear();

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					mcpAuth: "api-key",
					agent: ["opencode"],
					projectId: "prj-example",
					linkProject,
					initConfig,
					analytics: true,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(CannotMintApiKeyError);

		expect(
			vi
				.mocked(trackEvent)
				.mock.calls.find((call) => call[0] === "cli_init_end")?.[1],
		).toEqual(
			expect.objectContaining({
				outcome: "error",
				agent_setup: "skills-mcp",
				tooling_installed: ["skills"],
			}),
		);

		expect(ops.installMcp).toHaveBeenCalledTimes(1);
		expect(ops.installSkills).toHaveBeenCalledTimes(1);
		expect(linkProject).toHaveBeenCalled();
		expect(initConfig).toHaveBeenCalled();
		const out = stdoutText(stdout);
		expect(out).toContain("Neon setup failed.");
		expect(out).toContain("Agents   skills: opencode");
		expect(out).not.toContain("skills and MCP");
		expect(out).toContain(
			"mcp -y --agent opencode --api-key <personal-api-key>",
		);
		expect(out).toContain("mcp -y --agent opencode --oauth");
	});

	test("--mcp-auth api-key without credentials finishes the offline pin and neon.ts, then reports MCP", async () => {
		const cwd = mkdtempSync(
			join(tmpdir(), "neon-init-mcp-key-signed-out-"),
		);
		writeFileSync(join(cwd, "package.json"), "{}\n");
		writeFileSync(
			join(cwd, ".neon"),
			JSON.stringify({ projectId: "prj-old", branch: "main" }),
		);
		const ops = makeOperations();
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");
		const { MCP_API_KEY_NEEDS_AUTH } = await import("../init/copy.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					mcpAuth: "api-key",
					agent: ["opencode"],
					orgId: "org-new",
					projectId: "prj-new",
					branch: "br-new",
					initConfig,
					hasLocalCredentials: () => false,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(MCP_API_KEY_NEEDS_AUTH);

		expect(ops.installMcp).not.toHaveBeenCalled();
		expect(initConfig).toHaveBeenCalled();
		expect(JSON.parse(readFileSync(join(cwd, ".neon"), "utf8"))).toEqual({
			orgId: "org-new",
			projectId: "prj-new",
			branch: "br-new",
		});
		const out = stdoutText(stdout);
		expect(out).toContain("Neon setup failed.");
		expect(out).toContain("minting its API key needs a signed-in CLI");
		expect(out).toContain(
			"mcp -y --agent opencode --api-key <personal-api-key>",
		);
		expect(out).toContain("Set NEON_API_KEY to an API key from");
	});

	test("without -y, API-key MCP runs after link signs in", async () => {
		const cwd = mkdtempSync(
			join(tmpdir(), "neon-init-mcp-key-interactive-"),
		);
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				mcpAuth: "api-key",
				agent: ["opencode"],
				projectId: "prj-example",
				config: false,
				linkProject,
				hasLocalCredentials: () => false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(linkProject).toHaveBeenCalled();
		expect(ops.installMcp).toHaveBeenCalledTimes(1);
		expect(ops.installMcp.mock.calls[0]?.[0].oauth).toBeFalsy();
		expect(takeCommandSuccessExtras()).toMatchObject({
			tooling_installed: ["skills", "mcp"],
		});
	});

	test("an MCP-only agent whose key cannot be minted reports no agent tooling", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-only-fail-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { CannotMintApiKeyError } = await import("../mcp/mint.js");
		ops.installMcp.mockRejectedValue(new CannotMintApiKeyError());
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					mcpAuth: "api-key",
					agent: ["mcporter"],
					link: false,
					config: false,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(CannotMintApiKeyError);

		expect(ops.installSkills).not.toHaveBeenCalled();
		const out = stdoutText(stdout);
		expect(out).toContain("Neon setup failed.");
		expect(out).toMatch(/Agents\s+skipped/);
		expect(out).not.toMatch(/Agents\s+.*MCP/);
	});

	test("Recommended installs the plugin globally for detected agents", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-rec-plugin-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				config: false,
				link: false,
				contextFile: join(cwd, ".neon"),
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(stepKinds(ops)).toEqual(["plugins"]);
		expect(ops.calls[0]?.options).toMatchObject({
			yes: true,
			agents: ["cursor"],
		});
		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "existing",
			agent_setup: "plugin",
			tooling_installed: ["plugins"],
		});
	});

	test("Recommended vscode-only uses the global plugin", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-vscode-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				config: false,
				link: false,
				contextFile: join(cwd, ".neon"),
				detectProjectAgents: () => ["vscode"],
			}),
		);

		expect(stepKinds(ops)).toEqual(["plugins"]);
		expect(ops.calls[0]?.options).toMatchObject({
			yes: true,
			agents: ["vscode"],
		});
	});

	describe("when a plugin's agent CLI cannot run it", () => {
		const fakeCommand = (name: string, body: string): string => {
			const bin = mkdtempSync(join(tmpdir(), "neon-init-agent-cli-"));
			writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
			return bin;
		};

		test("Recommended installs skills and MCP for an outdated Copilot CLI", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-old-copilot-"));
			writeFileSync(join(cwd, "package.json"), "{}\n");
			fakeCommand("copilot", 'echo "GitHub Copilot CLI 0.0.399."');
			const ops = makeOperations();
			const stderr = vi
				.spyOn(process.stderr, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");

			await handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					config: false,
					link: false,
					contextFile: join(cwd, ".neon"),
					detectProjectAgents: () => ["cursor", "github-copilot-cli"],
				}),
			);

			expect(ops.calls[0]).toMatchObject({
				kind: "plugins",
				options: { agents: ["cursor"] },
			});
			expect(
				ops.calls
					.filter((call) => call.kind !== "plugins")
					.map((call) => call.kind),
			).toEqual(["skills", "mcp"]);
			expect(stdoutText(stderr)).toContain(
				'GitHub Copilot CLI: "copilot" is GitHub Copilot CLI 0.0.399, older than the 0.0.400 its plugin needs, so its plugin cannot install. Installing Neon skills and MCP instead.',
			);
		});

		test("--no-agent-setup never runs the agent CLI", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-no-probe-"));
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const marker = join(cwd, "probed");
			fakeCommand("copilot", `printf ran > "${marker}"`);
			const { handler } = await import("./init.js");

			await handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					yes: true,
					agentSetup: false,
					config: false,
					link: false,
					contextFile: join(cwd, ".neon"),
					detectProjectAgents: () => ["github-copilot-cli"],
				}),
			);

			expect(existsSync(marker)).toBe(false);
		});

		describe("when the command is not on PATH", () => {
			const runInit = async (overrides: Record<string, unknown>) => {
				const cwd = mkdtempSync(
					join(tmpdir(), "neon-init-no-copilot-"),
				);
				writeFileSync(join(cwd, "package.json"), "{}\n");
				vi.stubEnv(
					"PATH",
					mkdtempSync(join(tmpdir(), "neon-init-empty-path-")),
				);
				const ops = makeOperations();
				const stderr = vi
					.spyOn(process.stderr, "write")
					.mockReturnValue(true);
				const stdout = vi
					.spyOn(process.stdout, "write")
					.mockReturnValue(true);
				const { handler } = await import("./init.js");
				await handler(
					baseProps({
						cwd,
						operations: ops,
						yes: true,
						config: false,
						link: false,
						contextFile: join(cwd, ".neon"),
						...overrides,
					}),
				);
				return {
					ops,
					stderr: stdoutText(stderr),
					stdout: stdoutText(stdout),
				};
			};
			const skipped =
				'Skipping GitHub Copilot CLI: "copilot" was not found on PATH. To set it up anyway, pass --agent github-copilot-cli.';

			test.each([
				["github-copilot-cli", skipped],
				[
					"grok-build",
					'Skipping Grok Build: "grok" was not found on PATH. To set it up anyway, pass --agent grok-build.',
				],
			])("Recommended leaves a detected %s out", async (agent, warning) => {
				const { ops, stderr } = await runInit({
					detectInstalledAgents: async () => ["cursor", agent],
				});

				expect(stepKinds(ops)).toEqual(["plugins"]);
				expect(ops.calls[0]?.options).toMatchObject({
					agents: ["cursor"],
				});
				expect(stderr).toContain(warning);
			});

			test("Recommended with only Copilot CLI detected installs the default skills", async () => {
				const { ops, stdout } = await runInit({
					detectInstalledAgents: async () => ["github-copilot-cli"],
				});

				expect(stepKinds(ops)).toEqual(["skills"]);
				expect(ops.calls[0]?.options).toMatchObject({
					agents: ["cursor", "codex"],
				});
				expect(stdout).toContain(NO_AGENTS_FALLBACK_STATUS);
			});

			test("Custom -y with MCP flags leaves a detected Copilot CLI out", async () => {
				const { ops, stderr } = await runInit({
					mcpAuth: "api-key",
					detectInstalledAgents: async () => [
						"opencode",
						"github-copilot-cli",
					],
				});

				expect(stepKinds(ops)).toEqual(["skills", "mcp"]);
				expect(ops.calls[0]?.options).toMatchObject({
					agents: ["opencode"],
				});
				expect(ops.calls[1]?.options).toMatchObject({
					agent: ["opencode"],
				});
				expect(stderr).toContain(skipped);
			});

			test("a named Copilot CLI still gets skills and MCP", async () => {
				const { ops, stderr } = await runInit({
					agent: ["github-copilot-cli"],
				});

				expect(stepKinds(ops)).toEqual(["skills", "mcp"]);
				expect(ops.calls[1]?.options).toMatchObject({
					agent: ["github-copilot-cli"],
				});
				expect(stderr).not.toContain("Skipping GitHub Copilot CLI");
			});

			test("a named Copilot CLI with --skill still gets skills", async () => {
				const { ops, stderr } = await runInit({
					agent: ["github-copilot-cli"],
					skill: ["neon-postgres"],
				});

				expect(stepKinds(ops)).toEqual(["skills"]);
				expect(ops.calls[0]?.options).toMatchObject({
					agents: ["github-copilot-cli"],
				});
				expect(stderr).not.toContain("Skipping GitHub Copilot CLI");
			});

			test("the skills and MCP pickers list a detected Copilot CLI unchecked", async () => {
				const picks: { available: string[]; detected: string[] }[] = [];
				const { stderr } = await runInit({
					yes: false,
					detectInstalledAgents: async () => [
						"opencode",
						"github-copilot-cli",
					],
					pickAgentSetup: async () => "skills-mcp",
					pickAgents: async (input: {
						available: string[];
						detected: string[];
					}) => {
						picks.push(input);
						return input.detected;
					},
				});

				expect(picks).toHaveLength(2);
				for (const pick of picks) {
					expect(pick.available).toContain("github-copilot-cli");
					expect(pick.detected).toEqual(["opencode"]);
				}
				expect(stderr).not.toContain("Skipping GitHub Copilot CLI");
			});
		});
	});

	test("Recommended mixed agents install plugin and skills/MCP", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mixed-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				config: false,
				link: false,
				contextFile: join(cwd, ".neon"),
				detectProjectAgents: () => ["cursor", "opencode"],
			}),
		);

		expect(stepKinds(ops)).toEqual(["plugins", "skills", "mcp"]);
		expect(ops.calls[0]?.options).toMatchObject({
			yes: true,
			agents: ["cursor"],
		});
		expect(takeCommandSuccessExtras()?.agent_setup).toBe("mixed");
	});

	test("named mixed agents succeed on init", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-named-mixed-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				agent: ["cursor", "opencode"],
				link: false,
				config: false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(stepKinds(ops)).toEqual(
			expect.arrayContaining(["plugins", "skills", "mcp"]),
		);
		expect(takeCommandSuccessExtras()?.agent_setup).toBe("mixed");
	});

	test("named --agent without -y is Custom and does not prompt", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-named-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const pickMode = vi.fn(async () => "recommended" as const);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				agent: ["cursor", "claude-code"],
				link: false,
				config: false,
				pickMode,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(pickMode).not.toHaveBeenCalled();
		expect(stepKinds(ops)).toEqual(["plugins"]);
		expect(ops.calls[0]?.options).toMatchObject({
			// Named agents always run their step with -y (no picker needed),
			// even though init overall was interactive.
			yes: true,
			agents: ["cursor", "claude-code"],
		});
	});

	test("named global-only MCP agent uses the default global location", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-global-mcp-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				agent: ["windsurf"],
				link: false,
				config: false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(stepKinds(ops)).toEqual(["skills", "mcp"]);
		expect(ops.calls[0]?.options).toMatchObject({ agents: ["windsurf"] });
		expect(ops.calls[1]?.options).toMatchObject({ agent: ["windsurf"] });
	});

	test("oauth MCP scopes to the linked project when --mcp-project-scoped is set", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-pin-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-pin", branch: "main" })}\n`,
		);
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				agent: ["opencode"],
				mcpAuth: "oauth",
				mcpConfigLocation: "project",
				mcpProjectScoped: true,
				link: false,
				config: false,
				contextFile,
			}),
		);

		const mcp = ops.calls.find((call) => call.kind === "mcp");
		expect(mcp?.options).toMatchObject({
			oauth: true,
			project: true,
			projectId: "proj-pin",
		});
		expect(stepKinds(ops)).toEqual(["skills", "mcp"]);
	});

	test("project MCP config rejects an unsupported agent", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-location-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					agent: ["windsurf"],
					skill: ["neon"],
					mcpAuth: "oauth",
					mcpConfigLocation: "project",
					link: false,
					config: false,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(
			/--agent windsurf cannot install project-level MCP config.*--mcp-config-location global/,
		);
		expect(ops.calls).toEqual([]);
	});

	test("project MCP config warns and continues when another agent is supported", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-partial-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				agent: ["cursor", "windsurf"],
				skill: ["neon"],
				mcpAuth: "oauth",
				mcpConfigLocation: "project",
				link: false,
				config: false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(
			stderr.mock.calls.map((call) => String(call[0])).join(""),
		).toMatch(
			/Skipped project-level MCP config for windsurf.*--mcp-config-location global/,
		);
		const skills = ops.calls.find((call) => call.kind === "skills");
		expect(skills?.options.agents).toEqual(
			expect.arrayContaining(["cursor", "windsurf"]),
		);
		const mcp = ops.calls.find((call) => call.kind === "mcp");
		expect(mcp?.options.agent).toEqual(["cursor"]);
	});

	test("-y --skill is Custom skills, not Recommended plugin", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-skill-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				skill: ["neon"],
				agent: ["cursor"],
				link: false,
				config: false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(stepKinds(ops)).toEqual(["skills"]);
		expect(ops.calls[0]?.options).toMatchObject({ skills: ["neon"] });
		expect(takeCommandSuccessExtras()?.agent_setup).toBe("skills");
	});

	test("-y --skill and --mcp-auth is skills and MCP", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-skill-mcp-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				skill: ["neon"],
				mcpAuth: "oauth",
				agent: ["opencode"],
				link: false,
				config: false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(stepKinds(ops)).toEqual(["skills", "mcp"]);
		expect(ops.calls[0]?.options).toMatchObject({ skills: ["neon"] });
		const mcp = ops.calls.find((call) => call.kind === "mcp");
		expect(mcp?.options).toMatchObject({ oauth: true });
	});

	test("-y --mcp-auth with only an MCP-only agent detected skips fallback skills", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-mcp-only-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		mkdirSync(join(cwd, "config"));
		writeFileSync(join(cwd, "config", "mcporter.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				mcpAuth: "oauth",
				link: false,
				config: false,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(stepKinds(ops)).toEqual(["mcp"]);
		const mcp = ops.calls.find((call) => call.kind === "mcp");
		expect(mcp?.options.agent).toEqual(["mcporter"]);
	});

	test("-y --mcp-config-location project rejects a detected agent without project MCP", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-mcp-location-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: ops,
					yes: true,
					mcpConfigLocation: "project",
					mcpAuth: "oauth",
					detectInstalledAgents: async () => ["cline"],
					link: false,
					config: false,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow("cline cannot install project-level MCP config");
		expect(stepKinds(ops)).toEqual([]);
	});

	test("--no-agent-setup with --skill fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-skip-skill-"));
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					agentSetup: false,
					skill: ["neon"],
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(NO_AGENT_SETUP_CONFLICT);
	});

	test("-y --claimable is Custom and does not force Recommended", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-yes-claim-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				yes: true,
				claimable: true,
				agentSetup: false,
				config: false,
				hasLocalCredentials: () => false,
				createClaimable,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(createClaimable).toHaveBeenCalled();
	});

	test("-y --claimable with an MCP-only agent uses OAuth", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-mcp-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				claimable: true,
				agent: ["mcporter"],
				config: false,
				hasLocalCredentials: () => false,
				createClaimable,
				contextFile: join(cwd, ".neon"),
			}),
		);

		const mcp = ops.calls.find((call) => call.kind === "mcp");
		expect(mcp?.options).toMatchObject({ oauth: true });
		expect(mcp?.options.agent).toEqual(["mcporter"]);
		expect(createClaimable).toHaveBeenCalled();
	});

	test("-y --claimable --project-name names the claimable project", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-name-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				yes: true,
				claimable: true,
				projectName: "my-app",
				agentSetup: false,
				config: false,
				hasLocalCredentials: () => false,
				createClaimable,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(createClaimable).toHaveBeenCalledWith(
			expect.objectContaining({ projectName: "my-app" }),
		);
	});

	test("-y --claimable --region-id creates the claimable project in that region", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-region-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				yes: true,
				claimable: true,
				regionId: "aws-eu-central-1",
				agentSetup: false,
				config: false,
				hasLocalCredentials: () => false,
				createClaimable,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(createClaimable).toHaveBeenCalledWith(
			expect.objectContaining({ regionId: "aws-eu-central-1" }),
		);
	});

	test("--claimable with an account link flag fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-org-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					yes: true,
					claimable: true,
					orgId: "org-test",
					regionId: "aws-eu-central-1",
					agentSetup: false,
					config: false,
					createClaimable,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(CLAIMABLE_ACCOUNT_FLAGS);
		expect(createClaimable).not.toHaveBeenCalled();
	});

	test("--claimable in an already linked directory fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-linked-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "prj-existing", branch: "main" })}\n`,
		);
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					yes: true,
					claimable: true,
					agentSetup: false,
					config: false,
					createClaimable,
					contextFile,
				}),
			),
		).rejects.toThrow(CLAIMABLE_ALREADY_LINKED);
		expect(createClaimable).not.toHaveBeenCalled();
	});

	test("-y --claimable with credentials still defaults MCP to OAuth", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-authed-mcp-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				yes: true,
				claimable: true,
				agent: ["mcporter"],
				mcpConfigLocation: "global",
				config: false,
				hasLocalCredentials: () => true,
				createClaimable,
				contextFile: join(cwd, ".neon"),
			}),
		);

		const mcp = ops.calls.find((call) => call.kind === "mcp");
		expect(mcp?.options).toMatchObject({ oauth: true });
		expect(mcp?.options.agent).toEqual(["mcporter"]);
		expect(createClaimable).toHaveBeenCalled();
	});

	test("-y --claimable --mcp-auth api-key fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-apikey-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					yes: true,
					claimable: true,
					agent: ["mcporter"],
					mcpAuth: "api-key",
					config: false,
					hasLocalCredentials: () => true,
					createClaimable,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(CLAIMABLE_MCP_API_KEY);
		expect(createClaimable).not.toHaveBeenCalled();
	});

	test("--mcp-project-scoped without a linked project fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-pin-noproject-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					yes: true,
					mcpProjectScoped: true,
					agent: ["opencode"],
					link: false,
					config: false,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(MCP_SCOPED_NEEDS_PROJECT);
	});

	test("--skill with an agent that cannot install skills fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-skill-mcporter-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					yes: true,
					skill: ["neon"],
					agent: ["mcporter"],
					link: false,
					config: false,
					contextFile: join(cwd, ".neon"),
				}),
			),
		).rejects.toThrow(namedAgentsUnavailable(["mcporter"]));
	});

	test.each([
		[[], "skip"],
		[["skills"], "skills"],
		[["mcp"], "mcp"],
		[["skills", "mcp"], "skills-mcp"],
	] as const)("Custom runs selected steps %j and continues", async (steps, result) => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-skip-all-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				link: false,
				linkProject,
				initConfig,
				contextFile: join(cwd, ".neon"),
				pickAgentSetup: pickSkillsMcp,
				pickAgents: async ({
					setup,
				}: {
					setup: "plugin" | "skills" | "mcp";
				}) =>
					steps.some((step) => step === setup)
						? ["opencode"]
						: undefined,
				mcpConfigLocation: "global",
				mcpAuth: "oauth",
				pickConfig: async () => false,
			}),
		);

		expect(stepKinds(ops)).toEqual(steps);
		expect(linkProject).not.toHaveBeenCalled();
		expect(initConfig).not.toHaveBeenCalled();
		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "existing",
			agent_setup: result,
			tooling_installed: [...steps],
		});
	});

	test("Custom asks MCP location and auth only after MCP agents are picked", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-mcp-order-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const asked: string[] = [];
		const { handler } = await import("./init.js");
		const run = (mcpAgents: AgentType[] | undefined) =>
			handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					link: false,
					contextFile: join(cwd, ".neon"),
					pickAgentSetup: pickSkillsMcp,
					pickAgents: async ({
						setup,
					}: {
						setup: "plugin" | "skills" | "mcp";
					}) => {
						asked.push(`agents:${setup}`);
						return setup === "mcp" ? mcpAgents : ["opencode"];
					},
					pickSkills: async () => {
						asked.push("skills");
						return ["neon-postgres"];
					},
					pickMcpConfigLocation: async () => {
						asked.push("location");
						return "global";
					},
					pickMcpAuth: async () => {
						asked.push("auth");
						return "oauth";
					},
					pickConfig: async () => false,
				}),
			);

		await run(["opencode"]);
		expect(asked).toEqual([
			"agents:skills",
			"skills",
			"agents:mcp",
			"location",
			"auth",
		]);
		asked.length = 0;
		await run(undefined);
		expect(asked).toEqual(["agents:skills", "skills", "agents:mcp"]);
	});

	test("skipping MCP discards its API-key requirement for claimable setup", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-skip-mcp-"));
		const ops = makeOperations();
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");
		await handler(
			baseProps({
				cwd,
				contextFile: join(cwd, ".neon"),
				operations: ops,
				claimable: true,
				config: false,
				mcpAuth: "api-key",
				mcpConfigLocation: "global",
				pickAgents: async () => undefined,
				createClaimable,
			}),
		);
		expect(ops.calls).toEqual([]);
		expect(createClaimable).toHaveBeenCalledOnce();
	});

	test("Custom unauthenticated can create a claimable project", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-claim-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const createClaimable = vi.fn().mockResolvedValue(undefined);
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				contextFile: join(cwd, ".neon"),
				hasLocalCredentials: () => false,
				agentSetup: false,
				config: false,
				createClaimable,
				linkProject,
				pickProjectSetup: async () => "claimable",
			}),
		);

		expect(createClaimable).toHaveBeenCalled();
		expect(linkProject).not.toHaveBeenCalled();
	});

	test("Custom plugin then links in process without a consent prompt", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-order-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const ops = makeOperations();
		const order: string[] = [];
		ops.installPlugins.mockImplementation(async (options) => {
			ops.calls.push({ kind: "plugins", options });
			order.push("plugins");
			return { scope: "global", rows: [], failed: [] };
		});
		const linkProject = vi.fn(async () => {
			order.push("link");
		});
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				contextFile: join(cwd, ".neon"),
				config: false,
				pickAgentSetup: async () => "plugin",
				detectProjectAgents: () => ["cursor"],
				linkProject,
			}),
		);

		expect(order).toEqual(["plugins", "link"]);
		expect(linkProject).toHaveBeenCalledWith(
			expect.objectContaining({
				config: false,
				cwd,
				envPull: true,
			}),
		);
	});

	test("--no-link skips authentication and linking", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-no-link-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		mkdirSync(join(cwd, ".cursor"));
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				link: false,
				linkProject,
				yes: true,
				config: false,
				contextFile: join(cwd, ".neon"),
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(stepKinds(ops)).toEqual(["plugins"]);
		expect(linkProject).not.toHaveBeenCalled();
	});

	test("link failure stops neon.ts setup", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-link-failure-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const linkProject = vi.fn().mockRejectedValue(new Error("link failed"));
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					linkProject,
					initConfig,
					contextFile: join(cwd, ".neon"),
					pickAgentSetup: async () => "skip",
				}),
			),
		).rejects.toThrow("link failed");

		expect(initConfig).not.toHaveBeenCalled();
	});

	test("already linked skips link and keeps an existing neon.ts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-linked-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1" })}\n`,
		);
		const ops = makeOperations();
		const linkProject = vi.fn().mockResolvedValue(undefined);
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: ops,
				contextFile,
				linkProject,
				initConfig,
				pickAgentSetup: pickSkillsMcp,
				detectProjectAgents: () => ["opencode"],
				pickSkills: async () => [],
				pickMcpConfigLocation: async () => "global",
				pickMcpAuth: async () => "oauth",
			}),
		);

		expect(linkProject).not.toHaveBeenCalled();
		expect(initConfig).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd,
				install: true,
			}),
		);
		expect(stepKinds(ops)).toEqual(["skills", "mcp"]);
	});

	test("--no-config skips neon.ts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-no-config-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				config: false,
				link: false,
				initConfig,
				contextFile: join(cwd, ".neon"),
			}),
		);

		expect(initConfig).not.toHaveBeenCalled();
	});

	test("a failed env pull prints the failed heading and throws", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-env-fail-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
		);
		const envPull = vi
			.fn()
			.mockRejectedValue(new Error("env pull` failed"));
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await expect(
			handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					envPull,
					yes: true,
					contextFile,
					detectProjectAgents: () => ["cursor"],
				}),
			),
		).rejects.toThrow(/env pull` failed/);

		expect(envPull).toHaveBeenCalled();
		expect(stdoutText(stdout)).toContain("Neon setup failed.");
	});

	test("env pull after a new neon.ts on an already-linked branch", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-env-pull-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
		);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				envPull,
				yes: true,
				link: false,
				contextFile,
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(envPull).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd,
				projectId: "proj-1",
				branch: "main",
			}),
		);
	});

	test("services that may await a deploy are pulled when the branch has them", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-extra-svc-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
		);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				envPull,
				yes: true,
				link: false,
				services: ["auth"],
				contextFile,
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(envPull).toHaveBeenCalledTimes(1);
		expect(envPull).toHaveBeenCalledWith(
			expect.objectContaining({
				services: ["postgres", "auth"],
				optionalServices: ["auth"],
			}),
		);
		const out = stdoutText(stdout);
		expect(out).toContain("neon checkout dev --create");
		expect(out).toContain("neon config plan");
		expect(out).toContain("neon deploy");
		expect(out).not.toContain("neon env pull");
		expect(out).not.toContain("neon dev\n");
	});

	test("Functions next to a service awaiting a deploy keep their routing vars", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-fn-auth-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
		);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				envPull,
				yes: true,
				link: false,
				services: ["auth", "functions"],
				contextFile,
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(envPull).toHaveBeenCalledWith(
			expect.objectContaining({
				services: ["postgres", "auth", "functions"],
				envKeys: [],
				optionalServices: ["auth"],
			}),
		);
		const out = stdoutText(stdout);
		expect(out.indexOf("neon deploy")).toBeLessThan(
			out.indexOf("neon dev\n"),
		);
	});

	test.each([
		{
			name: "a new link",
			pinned: undefined,
			services: ["ai-gateway"],
			pulls: 1,
			heading: "Neon setup complete.",
			outcome: "success",
		},
		{
			name: "a linked branch",
			pinned: { projectId: "proj-1", branch: "main" },
			services: ["ai-gateway"],
			pulls: 1,
			heading: "Neon setup complete.",
			outcome: "success",
		},
		{
			name: "a linked branch",
			pinned: { projectId: "proj-1", branch: "main" },
			services: ["ai-gateway", "auth"],
			pulls: 1,
			heading: "Neon setup needs a next step.",
			outcome: "pending",
		},
		{
			name: "a linked branch",
			pinned: { projectId: "proj-1", branch: "main" },
			services: ["search"],
			pulls: 1,
			heading: "Neon setup needs a next step.",
			outcome: "pending",
		},
		{
			name: "a project pinned without a branch",
			pinned: { projectId: "proj-1" },
			services: ["ai-gateway"],
			pulls: 0,
			heading: "Neon setup needs a next step.",
			outcome: "pending",
		},
	])("-y --services $services after $name reports $outcome", async ({
		pinned,
		services,
		pulls,
		heading,
		outcome,
	}) => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-aigw-status-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		if (pinned) {
			writeFileSync(contextFile, `${JSON.stringify(pinned)}\n`);
		}
		const linkProject = vi.fn(async () => {
			writeFileSync(
				contextFile,
				`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
			);
		});
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");
		const { trackEvent } = await import("../analytics.js");
		vi.mocked(trackEvent).mockClear();

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				linkProject,
				envPull,
				yes: true,
				services,
				analytics: true,
				contextFile,
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(envPull).toHaveBeenCalledTimes(pulls);
		expect(stdoutText(stdout)).toContain(heading);
		const end = vi
			.mocked(trackEvent)
			.mock.calls.find((call) => call[0] === "cli_init_end")?.[1];
		expect(end).toEqual(expect.objectContaining({ outcome }));
	});

	test.each([
		{
			name: "a Postgres-only neon.ts",
			config: undefined,
			expected: "neon config plan",
		},
		{ name: "--no-config", config: false, expected: "neon config init" },
	])("-y next steps after $name", async ({ config, expected }) => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-next-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		const linkProject = vi.fn(async () => {
			writeFileSync(
				contextFile,
				`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
			);
		});
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				contextFile,
				linkProject,
				yes: true,
				detectProjectAgents: () => ["cursor"],
				...(config === false ? { config: false } : {}),
			}),
		);

		const out = stdoutText(stdout);
		expect(out).toContain("Neon setup complete.");
		expect(out).toContain(expected);
		if (config === false) {
			expect(out).not.toContain("neon deploy");
		} else {
			expect(out).toContain(
				"Deploy to your Neon project:\n  neon deploy",
			);
			expect(out).toContain("neon checkout dev --create");
			expect(out).toContain("Neon agent skills");
			expect(out).not.toContain("neon config init");
		}
	});

	test("link defers its env pull until neon.ts declares the services", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-deferred-pull-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		const order: string[] = [];
		const linkProject = vi.fn(async () => {
			order.push("link");
			writeFileSync(
				contextFile,
				`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
			);
		});
		const initConfig = vi.fn(async () => {
			order.push("config");
		});
		const envPull = vi.fn(async () => {
			order.push("env pull");
			return { status: "empty" as const };
		});
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				contextFile,
				linkProject,
				initConfig,
				envPull,
				pickAgentSetup: async () => "plugin",
				detectProjectAgents: () => ["cursor"],
				pickConfig: async () => true,
				pickServices: async () => ["ai-gateway", "functions"],
				pickPackageManager: async () => "npm",
			}),
		);

		expect(order).toEqual(["link", "config", "env pull"]);
		expect(linkProject).toHaveBeenCalledWith(
			expect.objectContaining({ envPull: true, deferEnvPull: true }),
		);
		expect(envPull).toHaveBeenCalledWith(
			expect.not.objectContaining({ services: expect.anything() }),
		);
		const out = stdoutText(stdout);
		expect(out).toContain("Neon agent skills");
		const positions = [
			"neon config plan",
			"neon deploy",
			"Optional, once deployed:",
			"neon dev\n",
			"neon checkout dev --create",
			"Neon agent skills",
		].map((text) => out.indexOf(text));
		expect(positions.every((at) => at >= 0)).toBe(true);
		expect(positions).toEqual(
			[...positions].sort((left, right) => left - right),
		);
	});

	test("link still gets env pulled when neon.ts is declined", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-declined-ts-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		const linkProject = vi.fn(async () => {
			writeFileSync(
				contextFile,
				`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
			);
		});
		const initConfig = vi.fn().mockResolvedValue(undefined);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				contextFile,
				linkProject,
				initConfig,
				envPull,
				pickAgentSetup: async () => "skip",
				pickConfig: async () => false,
			}),
		);

		expect(initConfig).not.toHaveBeenCalled();
		expect(envPull).toHaveBeenCalledTimes(1);
		expect(envPull).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "proj-1", branch: "main" }),
		);
	});

	test("env pull after neon.ts forwards an explicit API key", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-env-key-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
		);
		const { recordCredentialInputs: record } = await import(
			"@neon-internals/cli-core/auth_selection"
		);
		record({
			apiKeyFlag: "napi_flag",
			apiKeyEnv: "",
			profileEnv: "",
			profileFlag: "",
			configDir: "",
		});
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				envPull,
				yes: true,
				link: false,
				contextFile,
				detectProjectAgents: () => ["cursor"],
			}),
		);

		// `ensureAuth` (inside the real `pullInitEnv`) reads the recorded credential inputs
		// itself; this test just confirms init still reaches the env-pull step at all with
		// the expected project/branch. The credential-precedence behavior itself is covered
		// by `commands/auth.test.ts`.
		expect(envPull).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "proj-1", branch: "main" }),
		);
	});

	test("does not pull env when neon.ts already existed", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-existing-ts-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		writeFileSync(join(cwd, "neon.ts"), "export default {};\n");
		const contextFile = join(cwd, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
		);
		const envPull = vi.fn().mockResolvedValue({ status: "empty" });
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				envPull,
				yes: true,
				contextFile,
				detectProjectAgents: () => ["cursor"],
			}),
		);

		expect(envPull).not.toHaveBeenCalled();
	});

	describe("neon.ts for the project init links", () => {
		const linkTo = (contextFile: string, created: boolean) =>
			vi.fn(async () => {
				writeFileSync(
					contextFile,
					`${JSON.stringify({ projectId: "proj-1", branch: "main" })}\n`,
				);
				return { created };
			});

		const runYes = async (
			created: boolean,
			overrides: Record<string, unknown> = {},
		) => {
			const cwd = mkdtempSync(join(tmpdir(), "neon-init-seed-"));
			writeFileSync(join(cwd, "package.json"), "{}\n");
			const contextFile = join(cwd, ".neon");
			const linkProject = linkTo(contextFile, created);
			const initConfig = vi.fn().mockResolvedValue(undefined);
			const envPull = vi.fn().mockResolvedValue({ status: "empty" });
			const stdout = vi
				.spyOn(process.stdout, "write")
				.mockReturnValue(true);
			const { handler } = await import("./init.js");
			await handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					yes: true,
					contextFile,
					linkProject,
					initConfig,
					envPull,
					...overrides,
				}),
			);
			return {
				linkProject,
				initConfig,
				envPull,
				out: stdoutText(stdout),
			};
		};

		test("an existing project seeds neon.ts from its branch and pulls from that policy", async () => {
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();
			const { initConfig, envPull, out } = await runYes(false, {
				analytics: true,
			});

			expect(initConfig).toHaveBeenCalledTimes(1);
			expect(initConfig).toHaveBeenCalledWith(
				expect.objectContaining({
					install: true,
					fromBranch: true,
					project: expect.objectContaining({
						projectId: "proj-1",
						branch: "main",
					}),
				}),
			);
			expect(initConfig.mock.calls[0]?.[0]).not.toHaveProperty(
				"services",
			);
			expect(envPull).toHaveBeenCalledTimes(1);
			expect(envPull).toHaveBeenCalledWith(
				expect.not.objectContaining({ services: expect.anything() }),
			);
			expect(out).toContain("neon.ts created from the linked branch");
			const end = vi
				.mocked(trackEvent)
				.mock.calls.find((call) => call[0] === "cli_init_end")?.[1];
			expect(end).toEqual(
				expect.objectContaining({ config: "seeded", services: null }),
			);
		});

		test("a failed neon.ts step fails init at the config step", async () => {
			const { trackEvent } = await import("../analytics.js");
			vi.mocked(trackEvent).mockClear();
			const envPull = vi.fn();

			await expect(
				runYes(false, {
					analytics: true,
					initConfig: vi
						.fn()
						.mockRejectedValue(new Error("neon.ts step failed")),
					envPull,
				}),
			).rejects.toThrow("neon.ts step failed");
			expect(envPull).not.toHaveBeenCalled();
			const end = vi
				.mocked(trackEvent)
				.mock.calls.find((call) => call[0] === "cli_init_end")?.[1];
			expect(end).toEqual(
				expect.objectContaining({ error_step: "config" }),
			);
		});

		test("a new project keeps the starter policy", async () => {
			const { initConfig, out } = await runYes(true);

			expect(initConfig).toHaveBeenCalledWith(
				expect.objectContaining({ services: ["postgres"] }),
			);
			expect(initConfig.mock.calls[0]?.[0]).not.toHaveProperty(
				"fromBranch",
			);
			expect(initConfig.mock.calls[0]?.[0]).not.toHaveProperty("project");
			expect(out).not.toContain("from the linked branch");
		});

		test("Custom skips the services picker for an existing project and seeds", async () => {
			const pickServices = vi.fn(async () => ["auth" as const]);
			const { initConfig } = await runYes(false, {
				yes: false,
				pickAgentSetup: async () => "skip",
				pickConfig: async () => true,
				pickServices,
				pickPackageManager: async () => "npm",
			});

			expect(pickServices).not.toHaveBeenCalled();
			expect(initConfig).toHaveBeenCalledWith(
				expect.objectContaining({ fromBranch: true }),
			);
		});

		test("--services wins over seeding on an existing project", async () => {
			const { initConfig } = await runYes(false, { services: ["auth"] });

			expect(initConfig).toHaveBeenCalledWith(
				expect.objectContaining({ services: ["auth"] }),
			);
			expect(initConfig.mock.calls[0]?.[0]).not.toHaveProperty(
				"fromBranch",
			);
		});

		test("--no-config writes no neon.ts and leaves the env pull to link", async () => {
			const { linkProject, initConfig, envPull } = await runYes(false, {
				config: false,
			});

			expect(initConfig).not.toHaveBeenCalled();
			expect(linkProject).toHaveBeenCalledWith(
				expect.objectContaining({ envPull: true, deferEnvPull: false }),
			);
			expect(envPull).not.toHaveBeenCalled();
		});
	});

	test("a failed dependency install reports its cause on screen and in cli_init_end", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-install-fails-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		writeFileSync(join(cwd, "package-lock.json"), "{}\n");
		const { initCmd } = await import("./config.js");
		const initConfig = vi.fn<InitConfigFn>((input) =>
			initCmd({
				cwd: input.cwd,
				install: input.install,
				silent: true,
				requireInstall: true,
				...(input.services ? { services: input.services } : {}),
				...(input.packageManager
					? { packageManager: input.packageManager }
					: {}),
				run: () => Promise.resolve({ ok: false, detail: "ERESOLVE" }),
			}),
		);
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const { handler } = await import("./init.js");
		const { trackEvent } = await import("../analytics.js");
		vi.mocked(trackEvent).mockClear();

		await expect(
			handler(
				baseProps({
					cwd,
					operations: makeOperations(),
					yes: true,
					link: false,
					initConfig,
					analytics: true,
					contextFile: join(cwd, ".neon"),
					detectProjectAgents: () => ["cursor"],
				}),
			),
		).rejects.toThrow(
			"Could not install the Neon dependencies with npm (ERESOLVE).",
		);

		const out = stdoutText(stdout);
		expect(out).toContain(
			"Could not install the Neon dependencies with npm (ERESOLVE).",
		);
		expect(out).toContain(
			"npm stops on a peer dependency conflict in this project's dependency tree.",
		);
		expect(out).toContain("npm install --force @neon/config @neon/env");
		expect(out).not.toContain("npm install @neon/config @neon/env");
		const end = vi
			.mocked(trackEvent)
			.mock.calls.find((call) => call[0] === "cli_init_end")?.[1];
		expect(end).toEqual(
			expect.objectContaining({
				outcome: "error",
				error_step: "config",
				error_code: "DEPENDENCY_INSTALL_FAILED",
				error_message:
					"Could not install the Neon dependencies with npm (ERESOLVE).",
				error_detail: "ERESOLVE",
			}),
		);
	});

	test("funnel start and end share an id", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-funnel-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const { handler } = await import("./init.js");
		const { trackEvent } = await import("../analytics.js");
		vi.mocked(trackEvent).mockClear();

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				yes: true,
				link: false,
				config: false,
				analytics: true,
				contextFile: join(cwd, ".neon"),
				detectProjectAgents: () => ["cursor"],
			}),
		);

		const start = vi
			.mocked(trackEvent)
			.mock.calls.find((call) => call[0] === "cli_init_start");
		const end = vi
			.mocked(trackEvent)
			.mock.calls.find((call) => call[0] === "cli_init_end");
		expect(start?.[1]).toEqual(
			expect.objectContaining({
				authenticated: true,
				empty_directory: false,
				interactive: false,
				detected_agents: ["cursor"],
			}),
		);
		expect(end?.[1]).toEqual(
			expect.objectContaining({
				mode: "recommended",
				agent_setup: "plugin",
				outcome: "success",
			}),
		);
		expect(
			(start?.[1] as { init_run_id: string } | undefined)?.init_run_id,
		).toBe((end?.[1] as { init_run_id: string } | undefined)?.init_run_id);
	});
});

describe("init CLI", () => {
	cliTest("help describes the orchestrator", async ({ testCliCommand }) => {
		const { stdout, stderr } = await testCliCommand(["init", "--help"], {
			snapshot: false,
		});
		const help = `${stdout}\n${stderr}`;
		const flat = help.replace(/\s+/g, " ");
		expect(help).toMatch(/Recommended setup/);
		expect(help).toMatch(/plugin/i);
		expect(help).toMatch(/--no-agent-setup/);
		expect(help).toMatch(/-a, --agent/);
		expect(help).toMatch(/--claimable/);
		expect(help).toMatch(/--mcp-project-scoped/);
		expect(help).toMatch(/--mcp-config-location/);
		expect(help).not.toMatch(/--mcp-scope/);
		expect(help).not.toMatch(/--mcp-project-pin/);
		expect(help).not.toMatch(/--no-mcp-project-pin/);
		expect(help).not.toMatch(/--skip-template/);
		expect(help).not.toMatch(/--template/);
		expect(help).not.toMatch(/--project-setup/);
		expect(help).toMatch(/--no-link/);
		expect(help).toMatch(/--no-config/);
		expect(flat).toMatch(/does not scaffold/i);
		expect(flat).toMatch(/forwarded to plugins, or to skills and mcp/i);
		expect(flat).toMatch(/project-scoped key .*exits 1/);
		expect(flat).toMatch(/fall back to oauth/);
		expect(help).toMatch(/Plugin agents/);
		expect(help).toMatch(/Skills and MCP agents/);
		expect(help).not.toMatch(/installed apps/);
		expect(help).not.toMatch(/Set output format/);
	});

	test("Ctrl-C at the mode picker prints the cancellation summary", async () => {
		const root = mkdtempSync(join(tmpdir(), "neon-init-cancel-"));
		const spawnHelper = join(
			process.cwd(),
			"node_modules",
			"node-pty",
			"prebuilds",
			`${process.platform}-${process.arch}`,
			"spawn-helper",
		);
		if (existsSync(spawnHelper)) {
			chmodSync(spawnHelper, 0o755);
		}
		let output = "";
		const term = spawnPty(
			process.execPath,
			[
				join(process.cwd(), "dist/index.js"),
				"init",
				"--no-analytics",
				"--config-dir",
				join(root, "config"),
				"--context-file",
				join(root, ".neon"),
			],
			{
				name: "xterm-256color",
				cols: 120,
				rows: 40,
				cwd: root,
				env: {
					...process.env,
					CI: "",
					HOME: root,
					USERPROFILE: root,
					XDG_CONFIG_HOME: join(root, ".config"),
				},
			},
		);
		term.onData((chunk) => {
			output += chunk;
		});

		await waitForPtyText(
			term,
			() => output,
			"How would you like to set up Neon?",
		);
		term.write("\x03");

		expect(await waitForPtyExit(term)).toBe(1);
		const rendered = stripAnsi(output);
		expect(rendered).toContain("Neon setup cancelled.");
		expect(rendered).not.toContain("InitCancelled:");
	}, 20_000);

	test("Custom plugin picker does not preselect an agent whose plugin command is missing", async () => {
		const root = mkdtempSync(join(tmpdir(), "neon-init-preselect-"));
		mkdirSync(join(root, ".copilot"));
		mkdirSync(join(root, ".cursor"));
		const nodeBin = join(root, "node-bin");
		mkdirSync(nodeBin);
		symlinkSync(process.execPath, join(nodeBin, "node"));
		const spawnHelper = join(
			process.cwd(),
			"node_modules",
			"node-pty",
			"prebuilds",
			`${process.platform}-${process.arch}`,
			"spawn-helper",
		);
		if (existsSync(spawnHelper)) {
			chmodSync(spawnHelper, 0o755);
		}
		let output = "";
		const term = spawnPty(
			process.execPath,
			[
				join(process.cwd(), "dist/index.js"),
				"init",
				"--no-link",
				"--no-config",
				"--no-analytics",
				"--config-dir",
				join(root, "config"),
				"--context-file",
				join(root, ".neon"),
			],
			{
				name: "xterm-256color",
				cols: 120,
				rows: 40,
				cwd: root,
				// No XDG_CONFIG_HOME: add-mcp would look for Copilot CLI under it instead of ~/.copilot.
				env: {
					...Object.fromEntries(
						Object.entries(process.env).filter(
							([key]) => key !== "XDG_CONFIG_HOME",
						),
					),
					CI: "",
					HOME: root,
					USERPROFILE: root,
					PATH: nodeBin,
				},
			},
		);
		term.onData((chunk) => {
			output += chunk;
		});

		const exited = waitForPtyExit(term);
		try {
			await waitForPtyText(
				term,
				() => output,
				"How should Neon be added to your coding agents?",
			);
			term.write("\r");
			await waitForPtyText(term, () => output, "VS Code (vscode)");
			const rendered = stripAnsi(output);
			expect(rendered).toMatch(/◉\s+Cursor \(cursor\)/);
			expect(rendered).toMatch(
				/◯\s+GitHub Copilot CLI \(github-copilot-cli\)/,
			);
			term.write("\x1b[B".repeat(4));
			await waitForPtyText(
				term,
				() => output,
				'Detected, but "copilot" was not found on PATH. Its plugin cannot install.',
			);
		} finally {
			term.kill();
			await exited;
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	cliTest("rejects --data", async ({ testCliCommand }) => {
		await testCliCommand(["init", "--data", '{"step":"auth"}'], {
			snapshot: false,
			code: 1,
			stderr: expect.stringContaining("was removed"),
		});
	});

	cliTest("rejects --output json", async ({ testCliCommand }) => {
		await testCliCommand(["init"], {
			snapshot: false,
			output: "json",
			code: 1,
			stderr: expect.stringContaining("does not support --output"),
		});
	});

	cliTest("rejects --agent without a value", async ({ testCliCommand }) => {
		const { stderr } = await testCliCommand(["init", "--agent"], {
			snapshot: false,
			code: 1,
		});
		expect(stderr).toMatch(/--agent needs a value/);
	});

	cliTest("rejects an unknown --agent", async ({ testCliCommand }) => {
		const { stderr } = await testCliCommand(
			["init", "-y", "--agent", "not-an-agent"],
			{ snapshot: false, code: 1, outputTable: true },
		);
		expect(stderr).toMatch(/Unknown agent: <redacted invalid value>/);
		expect(stderr).not.toMatch(/Unknown argument: agent/);
	});

	cliTest(
		"rejects --no-config with --services",
		async ({ testCliCommand }) => {
			const { stderr } = await testCliCommand(
				["init", "--no-config", "--services", "auth"],
				{ snapshot: false, code: 1, outputTable: true },
			);
			expect(stderr).toMatch(
				/--no-config cannot be combined with --services/,
			);
		},
	);

	cliTest("rejects removed template flags", async ({ testCliCommand }) => {
		for (const flag of ["--template", "--skip-template"]) {
			const { stderr } = await testCliCommand(
				flag === "--template" ? ["init", flag, "hono"] : ["init", flag],
				{ snapshot: false, code: 1 },
			);
			expect(stderr).toMatch(/Unknown argument/);
		}
	});

	cliTest(
		"empty -y --no-config --no-link sets up in place",
		async ({ testCliCommand }) => {
			const root = mkdtempSync(join(tmpdir(), "neon-init-cli-empty-"));
			const cwd = join(root, "app");
			mkdirSync(cwd);
			const { stdout, stderr } = await testCliCommand(
				["init", "-y", "--no-config", "--no-link"],
				{
					snapshot: false,
					outputTable: true,
					apiKey: false,
					cwd,
					env: {
						HOME: root,
						USERPROFILE: root,
						XDG_CONFIG_HOME: join(root, ".config"),
						APPDATA: join(root, "AppData"),
						CODEX_HOME: join(root, ".codex"),
						CI: "true",
						...npmEnvForIsolatedHome(),
					},
				},
			);
			expect(`${stdout}\n${stderr}`).toMatch(
				/No coding agents detected/i,
			);
			expect(existsSync(join(cwd, ".agents"))).toBe(true);
			expect(existsSync(join(cwd, "package.json"))).toBe(false);
		},
		30_000,
	);

	cliTest(
		"unattended -y --no-config without auth prints the link next step",
		async ({ testCliCommand }) => {
			const root = mkdtempSync(join(tmpdir(), "neon-init-cli-unauth-"));
			const cwd = join(root, "app");
			mkdirSync(cwd);
			writeFileSync(join(cwd, "README.md"), "app\n");
			const { stdout, stderr } = await testCliCommand(
				["init", "-y", "--no-config"],
				{
					snapshot: false,
					outputTable: true,
					apiKey: false,
					cwd,
					env: {
						HOME: root,
						USERPROFILE: root,
						XDG_CONFIG_HOME: join(root, ".config"),
						APPDATA: join(root, "AppData"),
						CODEX_HOME: join(root, ".codex"),
						CI: "true",
						...npmEnvForIsolatedHome(),
					},
				},
			);
			const out = `${stdout}\n${stderr}`;
			expect(out).toContain("https://neon.com/signup");
			expect(out).toMatch(/neon link/);
			expect(out).toMatch(/neon claim create/);
		},
		30_000,
	);

	test("Custom skip records empty-skip and skip", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-telem-skip-"));
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				contextFile: join(cwd, ".neon"),
				pickAgentSetup: async () => "skip",
				pickConfig: async () => false,
				link: false,
			}),
		);

		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "empty-skip",
			agent_setup: "skip",
			tooling_installed: [],
		});
	});

	test("existing directory records existing", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-init-telem-existing-"));
		writeFileSync(join(cwd, "package.json"), "{}\n");
		const { handler } = await import("./init.js");

		await handler(
			baseProps({
				cwd,
				operations: makeOperations(),
				contextFile: join(cwd, ".neon"),
				link: false,
				config: false,
				pickAgentSetup: pickSkillsMcp,
				detectProjectAgents: () => ["opencode"],
				pickSkills: async () => [],
				pickMcpConfigLocation: async () => "global",
				pickMcpAuth: async () => "oauth",
			}),
		);

		expect(takeCommandSuccessExtras()).toEqual({
			init_kind: "existing",
			agent_setup: "skills-mcp",
			tooling_installed: ["skills", "mcp"],
		});
	});
});

describe("init flag parsing", () => {
	const parse = async (args: string[]) =>
		(await builder(
			yargs().scriptName("neon").exitProcess(false),
		).parseAsync(args)) as {
			config?: boolean;
			link?: boolean;
			agentSetup?: boolean;
			services?: string[];
		};

	test("--config is a three-state flag", async () => {
		expect((await parse([])).config).toBeUndefined();
		expect((await parse(["--config"])).config).toBe(true);
		expect((await parse(["--no-config"])).config).toBe(false);
	});

	test("--services accepts realtime", async () => {
		expect((await parse(["--services", "realtime"])).services).toEqual([
			"realtime",
		]);
	});

	test("--no-link skips project linking", async () => {
		expect((await parse([])).link).toBe(true);
		expect((await parse(["--no-link"])).link).toBe(false);
	});

	test("--no-agent-setup skips agent setup", async () => {
		expect((await parse(["--no-agent-setup"])).agentSetup).toBe(false);
		expect((await parse([])).agentSetup).toBe(true);
	});

	test("--claimable is a boolean flag", async () => {
		const argv = (await builder(
			yargs().scriptName("neon").exitProcess(false),
		).parseAsync(["--claimable"])) as { claimable?: boolean };
		expect(argv.claimable).toBe(true);
		expect(
			(
				(await builder(
					yargs().scriptName("neon").exitProcess(false),
				).parseAsync([])) as { claimable?: boolean }
			).claimable,
		).toBe(false);
	});

	test("--mcp-config-location is parsed", async () => {
		const argv = (await builder(
			yargs().scriptName("neon").exitProcess(false),
		).parseAsync(["--mcp-config-location", "project"])) as {
			mcpConfigLocation?: string;
		};
		expect(argv.mcpConfigLocation).toBe("project");
		expect(
			(
				(await builder(
					yargs().scriptName("neon").exitProcess(false),
				).parseAsync([])) as { mcpConfigLocation?: string }
			).mcpConfigLocation,
		).toBeUndefined();
	});

	test("--mcp-project-scoped is true only when passed", async () => {
		const argv = (await builder(
			yargs().scriptName("neon").exitProcess(false),
		).parseAsync(["--mcp-project-scoped"])) as {
			mcpProjectScoped?: boolean;
		};
		expect(argv.mcpProjectScoped).toBe(true);
		expect(
			(
				(await builder(
					yargs().scriptName("neon").exitProcess(false),
				).parseAsync([])) as { mcpProjectScoped?: boolean }
			).mcpProjectScoped,
		).toBe(false);
	});

	test("--services postgres is the raw postgres token", async () => {
		const argv = (await builder(
			yargs().scriptName("neon").exitProcess(false),
		).parseAsync(["--services", "postgres"])) as { services?: unknown };
		expect(argv.services).toEqual(["postgres"]);
	});
});
