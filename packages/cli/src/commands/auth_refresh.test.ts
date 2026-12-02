/** Forks `dist/index.js` because the 401 retry loop lives there. `CI=true` turns a browser fallback into a test failure. */

import { type ChildProcess, fork } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchErrorCode } from "../errors.js";
import { passesOutput } from "../test_utils/fixtures.js";
import {
	type NeonApiServer,
	startNeonApiServer,
} from "../test_utils/neon_api_server.js";
import {
	type RotatingOauthServer,
	startRotatingOauthServer,
} from "../test_utils/rotating_oauth_server.js";

let oauth: RotatingOauthServer;
let api: NeonApiServer;
let configDir = "";
const running = new Set<ChildProcess>();

const credentialsFile = () => join(configDir, "credentials.json");
const cliEntry = () => join(process.cwd(), "./dist/index.js");

beforeEach(async () => {
	oauth = await startRotatingOauthServer();
	api = await startNeonApiServer();
	configDir = mkdtempSync(join(tmpdir(), "neon-auth-refresh-"));
});

afterEach(async () => {
	for (const child of running) child.kill("SIGKILL");
	running.clear();
	rmSync(configDir, { recursive: true, force: true });
	await Promise.all([oauth.stop(), api.stop()]);
});

const seedCredentials = (
	overrides: Record<string, unknown> = {},
): Record<string, unknown> => {
	const issued = oauth.issue();
	const stored = {
		...issued,
		type: "oauth",
		expires_at: Date.now() + issued.expires_in * 1000,
		user_id: "user-1",
		...overrides,
	};
	writeFileSync(credentialsFile(), JSON.stringify(stored), { mode: 0o600 });
	return stored;
};

const readStored = (): Record<string, unknown> =>
	JSON.parse(readFileSync(credentialsFile(), "utf8"));

type RunResult = { code: number; stdout: string; stderr: string };

const forkCli = (
	args: string[],
	env: Record<string, string> = {},
	cwd?: string,
): ChildProcess => {
	if (!existsSync(cliEntry())) {
		throw new Error(
			`Built CLI missing at ${cliEntry()}. Run pnpm --filter neon build first.`,
		);
	}
	const child = fork(
		cliEntry(),
		[
			"--config-dir",
			configDir,
			"--api-host",
			api.url,
			"--oauth-host",
			oauth.url,
			"--client-id",
			"test-client",
			"--no-analytics",
			...(passesOutput(args) ? [] : ["--output", "json"]),
			...args,
		],
		{
			stdio: "pipe",
			...(cwd !== undefined ? { cwd } : {}),
			env: {
				PATH: process.env.PATH ?? "",
				HOME: configDir,
				CI: "true",
				FORCE_COLOR: "false",
				...env,
			},
		},
	);
	running.add(child);
	return child;
};

const runCli = (
	args: string[] = ["me"],
	env: Record<string, string> = {},
	cwd?: string,
): Promise<RunResult> => {
	const child = forkCli(args, env, cwd);

	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (d: Buffer) => {
		stdout += d.toString();
	});
	child.stderr?.on("data", (d: Buffer) => {
		stderr += d.toString();
	});

	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(
				new Error(
					`neon ${args.join(" ")} did not exit within 30s.\nstdout: ${stdout}\nstderr: ${stderr}`,
				),
			);
		}, 30_000);

		child.on("error", (err) => {
			clearTimeout(timer);
			running.delete(child);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			running.delete(child);
			resolve({ code: code ?? -1, stdout, stderr });
		});
	});
};

describe("a valid session", () => {
	it("is used as-is, without contacting the authorization server", async () => {
		seedCredentials();

		const result = await runCli();

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("user@example.com");
		expect(oauth.refreshAttempts()).toBe(0);
	});
});

describe("an expired session", () => {
	it("is refreshed, and the rotated token set replaces the old one", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });

		const result = await runCli();

		expect(result.code).toBe(0);
		expect(oauth.rotations()).toBe(1);

		const after = readStored();
		expect(after.access_token).not.toBe(before.access_token);
		expect(after.refresh_token).not.toBe(before.refresh_token);
		expect(after).toEqual({
			type: "oauth",
			access_token: expect.any(String),
			refresh_token: expect.any(String),
			expires_at: expect.any(Number),
			user_id: "user-1",
		});
	});

	it("names the OAuth profile in the refreshed `me` table", async () => {
		seedCredentials({ expires_at: Date.now() - 1000 });

		const result = await runCli(["me", "--output", "table"]);

		expect(result.code).toBe(0);
		expect(oauth.rotations()).toBe(1);
		expect(result.stdout).toMatch(
			/^Authentication\s+OAuth \(profile DEFAULT\)$/m,
		);
	});

	it("keeps the rotated token even when the command afterwards fails", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		api.failUserLookup(true);

		const failed = await runCli();
		expect(failed.code).toBe(1);
		expect(oauth.rotations()).toBe(1);

		const persisted = readStored();
		expect(persisted.access_token).not.toBe(before.access_token);

		api.failUserLookup(false);
		const recovered = await runCli();
		expect(recovered.code).toBe(0);
		expect(oauth.rotations()).toBe(1);
	});

	it("is left alone when the authorization server cannot be reached", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.setUnreachable(true);

		const result = await runCli();

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Could not reach the Neon authorization server",
		);
		expect(readStored().refresh_token).toBe(before.refresh_token);
	});

	it("reports a dead grant instead of opening a browser", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.revoke(before.refresh_token as string);

		const result = await runCli();

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("invalid_grant");
		expect(result.stderr).toContain("neon login --profile");
		expect(result.stderr).not.toContain(
			"Cannot run interactive auth in CI",
		);
		expect(existsSync(credentialsFile())).toBe(true);
	});
});

describe("concurrent invocations", () => {
	it("share a single rotation instead of invalidating each other", async () => {
		seedCredentials({ expires_at: Date.now() - 1000 });

		const [first, second] = await Promise.all([runCli(), runCli()]);

		expect(oauth.refreshAttempts()).toBe(1);
		expect(oauth.rotations()).toBe(1);
		expect(first.code).toBe(0);
		expect(second.code).toBe(0);
		expect(readStored().expires_at).toBeGreaterThan(Date.now());
	});
});

describe("a 401 from the Neon API", () => {
	it("is recovered by refreshing, not by deleting the credentials", async () => {
		const before = seedCredentials();
		api.reject(before.access_token as string);

		const result = await runCli();

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("user@example.com");
		expect(oauth.rotations()).toBe(1);
		expect(existsSync(credentialsFile())).toBe(true);
	});

	it("keeps the credentials when the grant is dead", async () => {
		const before = seedCredentials();
		api.reject(before.access_token as string);
		oauth.revoke(before.refresh_token as string);

		const result = await runCli();

		expect(result.code).toBe(1);
		expect(existsSync(credentialsFile())).toBe(true);
		expect(result.stderr).toContain("invalid_grant");
		expect(result.stderr).not.toContain("deleting credentials");
	});

	it("keeps the credentials when the refresh cannot reach the server", async () => {
		const before = seedCredentials();
		api.reject(before.access_token as string);
		oauth.setUnreachable(true);

		const result = await runCli();

		expect(result.code).toBe(1);
		expect(existsSync(credentialsFile())).toBe(true);
		expect(readStored().refresh_token).toBe(before.refresh_token);
	});

	it("reports an API key rejection without touching stored credentials", async () => {
		seedCredentials();
		api.rejectAll(true);

		const result = await runCli(["me", "--api-key", "some-key"]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"rejected the key passed with --api-key. Pass a valid key, or drop --api-key to use a saved sign-in.",
		);
		expect(oauth.refreshAttempts()).toBe(0);
		expect(existsSync(credentialsFile())).toBe(true);
	});
});

describe("no usable credential", () => {
	it("makes `me` report signed out instead of starting a sign-in", async () => {
		const result = await runCli();

		expect(result.code).toBe(1);
		expect(result.stderr).toBe(
			[
				'Not signed in: profile "DEFAULT" has no stored credential.',
				"Set NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.",
				"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
				"",
			].join("\n"),
		);
		expect(result.stdout).toBe("");
	});

	it("makes `me` report an expired session that cannot be refreshed", async () => {
		seedCredentials({
			expires_at: Date.now() - 1000,
			refresh_token: undefined,
		});

		const result = await runCli();

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Not signed in: profile "DEFAULT" holds a session that has expired.',
		);
		expect(oauth.refreshAttempts()).toBe(0);
		expect(existsSync(credentialsFile())).toBe(true);
	});

	it("refuses interactive sign-in in CI and points at NEON_API_KEY", async () => {
		const result = await runCli(["projects", "list"]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Cannot run interactive auth in CI. Profile "DEFAULT" has no stored credential.\nSet NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.',
		);
	});

	it.each([
		"work",
		"DEFAULT",
	])("points `login --profile %s` in CI at saving a key on that profile, which NEON_API_KEY can't override", async (profile) => {
		const result = await runCli(["login", "--profile", profile]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			`Cannot run interactive auth in CI. Save an API key from https://console.neon.tech/app/settings/api-keys to this profile: \`echo "$KEY" | neon profile create ${profile} --api-key -\``,
		);
	});

	it("points `login` in CI at NEON_API_KEY when no profile is chosen", async () => {
		const result = await runCli(["login"]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Cannot run interactive auth in CI. Set NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.",
		);
	});

	it("points `login` in CI at the profile NEON_PROFILE chose", async () => {
		const result = await runCli(["login"], { NEON_PROFILE: "work" });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Cannot run interactive auth in CI. Save an API key from https://console.neon.tech/app/settings/api-keys to this profile: `echo "$KEY" | neon profile create work --api-key -`',
		);
	});
});

describe("no usable credential and no terminal, outside CI", () => {
	// The forked CLI's stdio streams are all pipes, as in an agent's shell. An empty PATH leaves the
	// browser opener nothing to launch, so a regression cannot open the developer's browser.
	const noTerminal = (): Record<string, string> => ({
		CI: "",
		NO_UPDATE_NOTIFIER: "1",
		PATH: join(configDir, "empty-path"),
	});

	const untilStderr = (child: ChildProcess, text: string): Promise<string> =>
		new Promise((resolve, reject) => {
			let stderr = "";
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`stderr never contained ${text}: ${stderr}`));
			}, 30_000);
			child.stderr?.on("data", (d: Buffer) => {
				stderr += d.toString();
				if (stderr.includes(text)) {
					clearTimeout(timer);
					child.kill("SIGKILL");
					resolve(stderr);
				}
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				reject(new Error(`exited ${code} before ${text}: ${stderr}`));
			});
		});

	it("fails with a sign-in hint instead of waiting for a browser", async () => {
		const result = await runCli(["projects", "list"], noTerminal());

		expect(result.code).toBe(1);
		expect(result.stderr).not.toContain("Awaiting authentication");
		expect(result.stderr).toContain(
			[
				'Not signed in: profile "DEFAULT" has no stored credential, and this shell has no terminal to start a browser sign-in from.',
				"Sign in with a browser on this machine: `neon login`",
				'Or create an API key in any browser at https://console.neon.tech/app/settings/api-keys and save it: `echo "$KEY" | neon profile create DEFAULT --api-key -`',
				"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
			].join("\n"),
		);
		const message = result.stderr.slice(
			result.stderr.indexOf("Not signed in:"),
		);
		expect(matchErrorCode(message)).toBe("NOT_SIGNED_IN");
	});

	it("names an expired session that cannot be refreshed", async () => {
		seedCredentials({
			expires_at: Date.now() - 1000,
			refresh_token: undefined,
		});

		const result = await runCli(["projects", "list"], noTerminal());

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Not signed in: profile "DEFAULT" holds a session that has expired, and this shell has no terminal',
		);
	});

	it.each([
		["login", ["login"]],
		["projects list --force-auth", ["projects", "list", "--force-auth"]],
	])("still starts the browser sign-in for `neon %s`", async (_, args) => {
		const stderr = await untilStderr(
			forkCli(args, noTerminal()),
			"Auth Url:",
		);

		expect(stderr).toContain(
			"Awaiting authentication in web browser (up to 10 minutes).",
		);
	});
});

describe("a damaged credentials file", () => {
	it("is reported rather than silently replaced with a new sign-in", async () => {
		writeFileSync(credentialsFile(), '{"access_token": "abc', {
			mode: 0o600,
		});

		const result = await runCli();

		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/not valid JSON/);
		expect(result.stderr).not.toContain(
			"Cannot run interactive auth in CI",
		);
	});
});

describe("`neon init -y` from an agent shell", () => {
	const agentShell = { CI: "", NO_UPDATE_NOTIFIER: "1" };
	const initArgs = [
		"init",
		"--yes",
		"--org-id",
		"org-1",
		"--project-id",
		"proj-1",
		"--branch",
		"main",
		"--no-agent-setup",
		"--no-config",
		"--output",
		"table",
	];
	let cwd = "";

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neon-init-session-"));
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("finishes signed out when the stored session's grant is dead", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.revoke(before.refresh_token as string);

		const result = await runCli(initArgs, agentShell, cwd);

		expect(result.code).toBe(0);
		expect(result.stderr).toContain(
			'The stored Neon session for profile "DEFAULT" has expired and cannot be refreshed.',
		);
		expect(result.stdout).toContain("Sign in to use it:");
		expect(JSON.parse(readFileSync(join(cwd, ".neon"), "utf8"))).toEqual({
			orgId: "org-1",
			projectId: "proj-1",
			branch: "main",
		});
		expect(oauth.refreshAttempts()).toBe(1);
		expect(readStored()).toEqual(before);
	});

	it("finishes signed out when the expired session has no refresh token", async () => {
		seedCredentials({
			expires_at: Date.now() - 1000,
			refresh_token: undefined,
		});

		const result = await runCli(initArgs, agentShell, cwd);

		expect(result.code).toBe(0);
		expect(result.stderr).toContain(
			'The stored Neon session for profile "DEFAULT" has expired and cannot be refreshed.',
		);
		expect(existsSync(join(cwd, ".neon"))).toBe(true);
		expect(oauth.refreshAttempts()).toBe(0);
	});

	it("still reports an unreachable authorization server at the link step", async () => {
		seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.setUnreachable(true);

		const result = await runCli(initArgs, agentShell, cwd);

		expect(result.code).toBe(1);
		expect(result.stderr).not.toContain(
			"has expired and cannot be refreshed",
		);
		expect(result.stderr).toContain(
			"Could not reach the Neon authorization server",
		);
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	it("leaves an unusable credentials file to the step that needs it", async () => {
		writeFileSync(credentialsFile(), JSON.stringify({ type: "api_key" }), {
			mode: 0o600,
		});

		const result = await runCli(
			[
				"init",
				"--yes",
				"--no-link",
				"--no-agent-setup",
				"--no-config",
				"--output",
				"table",
			],
			agentShell,
			cwd,
		);

		expect(result.code).toBe(0);
		expect(result.stderr).not.toContain('has no "api_key" value');
	});

	it("links with a session that refreshes, without refreshing twice", async () => {
		seedCredentials({ expires_at: Date.now() - 1000 });

		const result = await runCli(initArgs, agentShell, cwd);

		expect(oauth.refreshAttempts()).toBe(1);
		expect(oauth.rotations()).toBe(1);
		expect(api.seenTokens()).toContain(readStored().access_token);
		// The test API serves no projects, so the verified link stops at the project lookup.
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Project 'proj-1' not found");
	});
});
