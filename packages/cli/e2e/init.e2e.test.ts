import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import { enableNeonAuth } from "@neon/e2e-harness/auth";
import { afterEach, describe, expect, it } from "vitest";
import { npmEnvForIsolatedHome } from "../src/test_utils/npm_env.js";
import {
	createProject,
	deleteProject,
	e2eTest,
	orgArgs,
	runCli,
	uniqueProjectName,
} from "./helpers.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.shift()?.();
});

const scratch = (): {
	configDir: string;
	contextFile: string;
	cwd: string;
	home: string;
} => {
	const root = mkdtempSync(join(tmpdir(), "neon-init-e2e-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const configDir = join(root, "config");
	const cwd = join(root, "app");
	mkdirSync(configDir);
	mkdirSync(cwd);
	return {
		configDir,
		contextFile: join(cwd, ".neon"),
		cwd,
		home: root,
	};
};

const isolatedAgentEnv = (
	home: string,
): Record<string, string | undefined> => ({
	HOME: home,
	USERPROFILE: home,
	XDG_CONFIG_HOME: join(home, ".config"),
	APPDATA: join(home, "AppData"),
	CODEX_HOME: join(home, ".codex"),
	NEON_API_KEY: undefined,
	// Every getCliAgent marker: with one, a signed-out `init -y` starts a browser sign-in.
	CURSOR_AGENT: undefined,
	AI_AGENT: undefined,
	CODEX_CI: undefined,
	KILO: undefined,
	QWEN_CODE: undefined,
	COPILOT_CLI: undefined,
	ANTIGRAVITY_AGENT: undefined,
	AMP_CURRENT_THREAD_ID: undefined,
	CLINE_ACTIVE: undefined,
	OPENCLAW_SHELL: undefined,
	CLAUDECODE: undefined,
	CLAUDE_CODE_CHILD_SESSION: undefined,
	CODEX: undefined,
	CODEX_THREAD_ID: undefined,
	CODEX_SESSION_ID: undefined,
	GEMINI_CLI: undefined,
	OPENCODE: undefined,
	GOOSE_TERMINAL: undefined,
	AGENT: undefined,
	CLINE: undefined,
	TERM_PROGRAM: undefined,
	CURSOR_TRACE_ID: undefined,
	CURSOR_EXTENSION_HOST_ROLE: undefined,
	CURSOR_LAYOUT: undefined,
	CURSOR_SPAWNED_BY_EXTENSION_ID: undefined,
	GIT_ASKPASS: undefined,
	VSCODE_GIT_ASKPASS_NODE: undefined,
	VSCODE_GIT_ASKPASS_MAIN: undefined,
	VSCODE_IPC_HOOK_CLI: undefined,
	VSCODE_PID: undefined,
	VSCODE_CWD: undefined,
	...npmEnvForIsolatedHome(),
});

describe("e2e — neon init", () => {
	it("help names Recommended setup", async () => {
		const dirs = scratch();
		const result = await runCli(["init", "--help"], {
			apiKey: null,
			configDir: dirs.configDir,
			contextFile: dirs.contextFile,
			json: false,
		});
		expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(
			/Recommended setup/,
		);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(/-y/);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(/-a, --agent/);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(/--no-config/);
	});

	it("rejects --data", async () => {
		const dirs = scratch();
		const result = await runCli(["init", "--data", '{"step":"auth"}'], {
			apiKey: null,
			configDir: dirs.configDir,
			contextFile: dirs.contextFile,
			json: false,
		});
		expect(result.code, result.stderr).toBe(1);
		expect(result.stderr).toMatch(/was removed/i);
	});

	it("unattended Recommended without auth skips link and does not scaffold", async () => {
		const dirs = scratch();
		writeFileSync(join(dirs.cwd, "README.md"), "app\n");
		const result = await runCli(["init", "-y", "--no-config"], {
			apiKey: null,
			configDir: dirs.configDir,
			contextFile: dirs.contextFile,
			cwd: dirs.cwd,
			json: false,
			env: isolatedAgentEnv(dirs.home),
		});
		expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(
			/No coding agents detected/i,
		);
		expect(`${result.stderr}\n${result.stdout}`).toContain(
			"https://neon.com/signup",
		);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(/neon link/);
		expect(`${result.stderr}\n${result.stdout}`).toMatch(
			/neon claim create/,
		);
		expect(existsSync(dirs.contextFile)).toBe(false);
		expect(existsSync(join(dirs.cwd, "src"))).toBe(false);
	});

	it("empty -y does not scaffold a starter template", async () => {
		const dirs = scratch();
		const result = await runCli(
			["init", "-y", "--no-config", "--no-link"],
			{
				apiKey: null,
				configDir: dirs.configDir,
				contextFile: dirs.contextFile,
				cwd: dirs.cwd,
				json: false,
				env: isolatedAgentEnv(dirs.home),
			},
		);
		expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
		expect(existsSync(join(dirs.cwd, "package.json"))).toBe(false);
		expect(existsSync(join(dirs.cwd, ".agents"))).toBe(true);
	});

	e2eTest(
		"Custom skip links an existing project without prompts",
		async ({ track }) => {
			const dirs = scratch();
			writeFileSync(join(dirs.cwd, "package.json"), "{}\n");
			const projectId = await createProject({
				name: uniqueProjectName("cli-init"),
			});
			track(projectId);
			try {
				const result = await runCli(
					[
						"init",
						"--no-agent-setup",
						"--no-config",
						"--project-id",
						projectId,
						...orgArgs(),
					],
					{
						configDir: dirs.configDir,
						contextFile: dirs.contextFile,
						cwd: dirs.cwd,
						json: false,
						env: isolatedAgentEnv(dirs.home),
					},
				);
				expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(
					0,
				);
				expect(existsSync(dirs.contextFile)).toBe(true);
				expect(result.stdout).toMatch(/linked/i);
			} finally {
				await deleteProject(projectId);
			}
		},
	);

	e2eTest(
		"sets up an empty directory without touching a parent's neon.ts or package.json",
		async ({ track }) => {
			const dirs = scratch();
			const parentConfig =
				'throw new Error("init evaluated the parent neon.ts");\n';
			writeFileSync(join(dirs.home, "neon.ts"), parentConfig);
			writeFileSync(join(dirs.home, "package.json"), "");
			const projectId = await createProject({
				name: uniqueProjectName("cli-init"),
			});
			track(projectId);
			try {
				const result = await runCli(
					[
						"init",
						"-y",
						"--no-agent-setup",
						// Corepack's pnpm shim fails on an unparsable package.json in any parent.
						"--package-manager",
						"npm",
						"--project-id",
						projectId,
						...orgArgs(),
					],
					{
						configDir: dirs.configDir,
						contextFile: dirs.contextFile,
						cwd: dirs.cwd,
						json: false,
						env: isolatedAgentEnv(dirs.home),
					},
				);
				const output = `${result.stderr}\n${result.stdout}`;
				expect(result.code, output).toBe(0);
				expect(output).not.toMatch(/WARNING|ERROR|npm error/);

				const manifest = JSON.parse(
					readFileSync(join(dirs.cwd, "package.json"), "utf8"),
				);
				expect(Object.keys(manifest.dependencies)).toEqual(
					expect.arrayContaining(["@neon/config", "@neon/env"]),
				);
				expect(existsSync(join(dirs.cwd, "neon.ts"))).toBe(true);
				const envLocal = readFileSync(
					join(dirs.cwd, ".env.local"),
					"utf8",
				);
				expect(/^DATABASE_URL="postgresql:\/\//m.test(envLocal)).toBe(
					true,
				);

				expect(
					readFileSync(join(dirs.home, "package.json"), "utf8"),
				).toBe("");
				expect(readFileSync(join(dirs.home, "neon.ts"), "utf8")).toBe(
					parentConfig,
				);
				expect(existsSync(join(dirs.home, "node_modules"))).toBe(false);
			} finally {
				await deleteProject(projectId);
			}
		},
	);

	e2eTest(
		"-y on an existing project writes neon.ts from the branch's services",
		async ({ track }) => {
			const dirs = scratch();
			const projectId = await createProject({
				name: uniqueProjectName("cli-init-seed"),
			});
			track(projectId);
			try {
				const { branches } = await apiRequest<{
					branches: Array<{ id: string; default: boolean }>;
				}>(`/projects/${projectId}/branches`);
				const branch = branches.find((candidate) => candidate.default);
				if (!branch)
					throw new Error(`${projectId} has no default branch`);
				await enableNeonAuth(projectId, branch.id);

				const result = await runCli(
					[
						"init",
						"-y",
						"--no-agent-setup",
						"--package-manager",
						"npm",
						"--project-id",
						projectId,
						...orgArgs(),
					],
					{
						configDir: dirs.configDir,
						contextFile: dirs.contextFile,
						cwd: dirs.cwd,
						json: false,
						env: isolatedAgentEnv(dirs.home),
					},
				);
				const output = `${result.stderr}\n${result.stdout}`;
				expect(result.code, output).toBe(0);

				expect(readFileSync(join(dirs.cwd, "neon.ts"), "utf8")).toMatch(
					/^\s*auth: true,$/m,
				);
				const manifest = JSON.parse(
					readFileSync(join(dirs.cwd, "package.json"), "utf8"),
				);
				expect(Object.keys(manifest.dependencies)).toEqual(
					expect.arrayContaining(["@neon/config", "@neon/env"]),
				);
				const envLocal = readFileSync(
					join(dirs.cwd, ".env.local"),
					"utf8",
				);
				for (const key of [
					"DATABASE_URL",
					"NEON_AUTH_BASE_URL",
					"NEON_AUTH_JWKS_URL",
				]) {
					expect(envLocal).toMatch(new RegExp(`^${key}=`, "m"));
				}
			} finally {
				await deleteProject(projectId);
			}
		},
	);

	e2eTest(
		"--services pulls a declared service the branch already has",
		async ({ track }) => {
			const dirs = scratch();
			const projectId = await createProject({
				name: uniqueProjectName("cli-init-services"),
			});
			track(projectId);
			try {
				const { branches } = await apiRequest<{
					branches: Array<{ id: string; default: boolean }>;
				}>(`/projects/${projectId}/branches`);
				const branch = branches.find((candidate) => candidate.default);
				if (!branch)
					throw new Error(`${projectId} has no default branch`);
				await enableNeonAuth(projectId, branch.id);

				const result = await runCli(
					[
						"init",
						"-y",
						"--no-agent-setup",
						"--package-manager",
						"npm",
						"--services",
						"auth",
						"--project-id",
						projectId,
						...orgArgs(),
					],
					{
						configDir: dirs.configDir,
						contextFile: dirs.contextFile,
						cwd: dirs.cwd,
						json: false,
						env: isolatedAgentEnv(dirs.home),
					},
				);
				const output = `${result.stderr}\n${result.stdout}`;
				expect(result.code, output).toBe(0);
				const envLocal = readFileSync(
					join(dirs.cwd, ".env.local"),
					"utf8",
				);
				for (const key of [
					"DATABASE_URL",
					"NEON_AUTH_BASE_URL",
					"NEON_AUTH_JWKS_URL",
				]) {
					expect(envLocal).toMatch(new RegExp(`^${key}=`, "m"));
				}
			} finally {
				await deleteProject(projectId);
			}
		},
	);
});
