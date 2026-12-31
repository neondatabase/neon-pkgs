/** Forks `dist/index.js` because the 401 retry loop lives there. `CI=true` turns a browser fallback into a test failure. */

import { type ChildProcess, fork } from "node:child_process";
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
import type { MutableResponse, OAuth2Server } from "oauth2-mock-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchErrorCode } from "../errors.js";
import { passesOutput } from "../test_utils/fixtures.js";
import {
	type NeonApiServer,
	startNeonApiServer,
} from "../test_utils/neon_api_server.js";
import { startOauthServer } from "../test_utils/oauth_server.js";
import { spawnInPty } from "../test_utils/pty.js";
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
				// Linux without a display reads as a remote session, which changes the guidance.
				DISPLAY: ":0",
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

// The forked CLI's stdio streams are all pipes, as in an agent's shell. An empty PATH leaves the
// browser opener nothing to launch, so a regression cannot open the developer's browser.
const noTerminal = (): Record<string, string> => ({
	CI: "",
	NO_UPDATE_NOTIFIER: "1",
	PATH: join(configDir, "empty-path"),
});

/** stdout and stderr together, in arrival order; a pty child writes everything to stdout. */
const outputOf = (child: ChildProcess, onData: (all: string) => void) => {
	let all = "";
	const append = (d: Buffer) => {
		all += d.toString();
		onData(all);
	};
	child.stdout?.on("data", append);
	child.stderr?.on("data", append);
	return () => all;
};

const untilOutput = (
	child: ChildProcess,
	text: string | RegExp,
	options: { kill?: boolean } = {},
): Promise<string> =>
	new Promise((resolve, reject) => {
		const found = (all: string) =>
			typeof text === "string" ? all.includes(text) : text.test(all);
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`output never contained ${text}: ${read()}`));
		}, 30_000);
		const read = outputOf(child, (all) => {
			if (!found(all)) return;
			clearTimeout(timer);
			if (options.kill !== false) child.kill("SIGKILL");
			resolve(all);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (!found(read())) {
				reject(new Error(`exited ${code} before ${text}: ${read()}`));
			}
		});
	});

/** The whole line: output arrives in chunks, and a cut-off URL fails the state check. */
const AUTH_URL_LINE = /Auth Url: \S+\r?\n/;

const untilExit = (
	child: ChildProcess,
): Promise<{ code: number; output: string }> =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`did not exit within 30s: ${read()}`));
		}, 30_000);
		const read = outputOf(child, () => {});
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, output: read() });
		});
	});

/** Follows the printed Auth Url's redirect to the CLI's loopback callback, as a browser would. */
const visitLikeABrowser = async (output: string): Promise<void> => {
	const url = /Auth Url: (\S+)/.exec(output)?.[1];
	if (!url) throw new Error(`No Auth Url in: ${output}`);
	const authorize = await fetch(url, { redirect: "manual" });
	const callback = authorize.headers.get("location");
	if (!callback) throw new Error("The authorize step did not redirect");
	const landed = await fetch(callback);
	expect(landed.status).toBe(200);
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

	it("reports a dead grant in CI as an expired session, pointing at NEON_API_KEY", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.revoke(before.refresh_token as string);

		const result = await runCli(["projects", "list"]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			[
				'Cannot run interactive auth in CI. Profile "DEFAULT" holds a session that has expired.',
				"Set NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.",
			].join("\n"),
		);
		expect(result.stderr).not.toContain("Auth Url:");
		expect(
			matchErrorCode(
				result.stderr.slice(result.stderr.indexOf("Cannot run")),
			),
		).toBe("AUTH_EXPIRED");
		expect(readStored()).toEqual(before);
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
	it("keeps the session when the token is accepted a moment later", async () => {
		const before = seedCredentials();
		api.rejectNext();

		const result = await runCli();

		expect({ code: result.code, stderr: result.stderr }).toEqual({
			code: 0,
			stderr: "",
		});
		expect(api.seenTokens()).toEqual([
			before.access_token,
			before.access_token,
		]);
		expect(oauth.refreshAttempts()).toBe(0);
		expect(readStored()).toEqual(before);
	});

	it("is recovered by refreshing, not by deleting the credentials", async () => {
		const before = seedCredentials();
		api.reject(before.access_token as string);

		const result = await runCli();

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("user@example.com");
		expect(oauth.rotations()).toBe(1);
		expect(existsSync(credentialsFile())).toBe(true);
	});

	it("runs the retried subcommand with its original arguments", async () => {
		const before = seedCredentials();
		api.reject(before.access_token as string);
		api.addBranch({
			id: "br-ci-run-1",
			name: "ci-run",
			project_id: "p-ci",
		});

		const result = await runCli([
			"branches",
			"delete",
			"ci-run",
			"--project-id",
			"p-ci",
		]);

		expect({ code: result.code, stderr: result.stderr }).toEqual({
			code: 0,
			stderr: "",
		});
		expect(api.deletedBranches()).toEqual(["p-ci/br-ci-run-1"]);
		expect(oauth.rotations()).toBe(1);
	});

	it("keeps the credentials and reports an expired session when the grant is dead", async () => {
		const before = seedCredentials();
		api.reject(before.access_token as string);
		oauth.revoke(before.refresh_token as string);

		const result = await runCli(["orgs", "list"]);

		expect(result.code).toBe(1);
		expect(readStored()).toEqual(before);
		expect(result.stderr).toContain(
			'Cannot run interactive auth in CI. Profile "DEFAULT" holds a session that has expired.',
		);
		expect(result.stderr).not.toContain("deleting credentials");
		expect(oauth.refreshAttempts()).toBe(1);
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
	it("fails with a sign-in hint instead of waiting for a browser", async () => {
		const result = await runCli(["projects", "list"], noTerminal());

		expect(result.code).toBe(1);
		expect(result.stderr).not.toContain("Auth Url:");
		expect(result.stderr).toContain(
			[
				'Not signed in: profile "DEFAULT" has no stored credential, and this shell has no terminal to start a browser sign-in from.',
				"Sign in with a browser on this machine: `neon login` prints an Auth Url and waits up to 10 minutes. A coding agent runs it in the background and gives the user the URL.",
				'Or use an API key: the user creates one at https://console.neon.tech/app/settings/api-keys, then sets NEON_API_KEY where this command runs, or saves it in their own terminal: `echo "$KEY" | neon profile create DEFAULT --api-key -`. Never paste a key into chat.',
				"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
			].join("\n"),
		);
		const message = result.stderr.slice(
			result.stderr.indexOf("Not signed in:"),
		);
		expect(matchErrorCode(message)).toBe("NOT_SIGNED_IN");
	});

	it("keeps the project name and region `link` was given in the claim create command", async () => {
		const cwd = mkdtempSync(join(configDir, "app-"));

		const result = await runCli(
			[
				"link",
				"--project-name",
				"my app",
				"--region-id",
				"aws-eu-central-1",
			],
			noTerminal(),
			cwd,
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Or create a temporary project without an account: `neon claim create --project-name 'my app' --region-id aws-eu-central-1` (it expires in 72 hours unless claimed)",
		);
	});

	it("offers no claim create to `link` with account flags", async () => {
		const cwd = mkdtempSync(join(configDir, "app-"));

		const result = await runCli(
			[
				"link",
				"--org-id",
				"org-example",
				"--project-name",
				"app",
				"--region-id",
				"aws-eu-central-1",
			],
			noTerminal(),
			cwd,
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Not signed in:");
		expect(result.stderr).not.toContain("claim create");
	});

	it("offers no claim create to `link` in a directory that pins an organization", async () => {
		const cwd = mkdtempSync(join(configDir, "app-"));
		writeFileSync(
			join(cwd, ".neon"),
			JSON.stringify({ orgId: "org-example" }),
		);

		const result = await runCli(
			[
				"link",
				"--project-name",
				"app",
				"--region-id",
				"aws-eu-central-1",
			],
			noTerminal(),
			cwd,
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Not signed in:");
		expect(result.stderr).not.toContain("claim create");
	});

	it("leaves another command's --region-id out of the claim create command", async () => {
		const cwd = mkdtempSync(join(configDir, "app-"));

		const result = await runCli(
			["vpc", "endpoint", "list", "--region-id", "aws-eu-central-1"],
			noTerminal(),
			cwd,
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
		);
	});

	it("gives a coding agent the same error", async () => {
		const result = await runCli(["projects", "list"], {
			...noTerminal(),
			CURSOR_AGENT: "1",
		});

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Not signed in: profile "DEFAULT" has no stored credential, and this shell has no terminal to start a browser sign-in from.',
		);
		expect(result.stderr).not.toContain("Auth Url:");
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
		expect(
			matchErrorCode(
				result.stderr.slice(result.stderr.indexOf("Not signed in:")),
			),
		).toBe("AUTH_EXPIRED");
	});

	it.each([
		["login", ["login"]],
		["projects list --force-auth", ["projects", "list", "--force-auth"]],
	])("still starts the browser sign-in for `neon %s`", async (_, args) => {
		const output = await untilOutput(
			forkCli(args, noTerminal()),
			"Auth Url:",
		);

		expect(output).toContain(
			"Finish signing in to Neon in a browser on this machine. Waiting up to 10 minutes.",
		);
	});
});

describe("a stored session whose refresh grant is rejected", () => {
	const seedDeadSession = (
		overrides: Record<string, unknown> = { expires_at: Date.now() - 1000 },
	): Record<string, unknown> => {
		const stored = seedCredentials(overrides);
		oauth.revoke(stored.refresh_token as string);
		return stored;
	};

	it("tells an agent shell with no terminal what to run, without starting a sign-in", async () => {
		const before = seedDeadSession();

		const result = await runCli(["projects", "list"], noTerminal());

		expect(result.code).toBe(1);
		expect(result.stderr).toBe(
			[
				'ERROR: Not signed in: profile "DEFAULT" holds a session that has expired, and this shell has no terminal to start a browser sign-in from.',
				"Sign in with a browser on this machine: `neon login` prints an Auth Url and waits up to 10 minutes. A coding agent runs it in the background and gives the user the URL.",
				'Or use an API key: the user creates one at https://console.neon.tech/app/settings/api-keys, then sets NEON_API_KEY where this command runs, or saves it in their own terminal: `echo "$KEY" | neon profile create DEFAULT --api-key -`. Never paste a key into chat.',
				"",
			].join("\n"),
		);
		expect(matchErrorCode(result.stderr.slice("ERROR: ".length))).toBe(
			"AUTH_EXPIRED",
		);
		expect(oauth.refreshAttempts()).toBe(1);
		expect(readStored()).toEqual(before);
	});

	it("gives a coding agent with no terminal the same error", async () => {
		seedDeadSession();

		const result = await runCli(["projects", "list"], {
			...noTerminal(),
			CURSOR_AGENT: "1",
		});

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'ERROR: Not signed in: profile "DEFAULT" holds a session that has expired, and this shell has no terminal to start a browser sign-in from.',
		);
		expect(result.stderr).not.toContain("Auth Url:");
	});

	it("makes `me` report signed out", async () => {
		seedDeadSession();

		const result = await runCli(["me"], noTerminal());

		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe(
			[
				'Not signed in: profile "DEFAULT" holds a session that has expired.',
				"Sign in with a browser on this machine: `neon login` prints an Auth Url and waits up to 10 minutes. A coding agent runs it in the background and gives the user the URL.",
				'Or use an API key: the user creates one at https://console.neon.tech/app/settings/api-keys, then sets NEON_API_KEY where this command runs, or saves it in their own terminal: `echo "$KEY" | neon profile create DEFAULT --api-key -`. Never paste a key into chat.',
				"",
			].join("\n"),
		);
	});

	it("names the profile in the sign-in command when --profile chose it", async () => {
		seedDeadSession();

		const result = await runCli(
			["projects", "list", "--profile", "DEFAULT"],
			noTerminal(),
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Sign in with a browser on this machine: `neon login --profile DEFAULT`",
		);
	});

	it("is never read when NEON_API_KEY selects a key", async () => {
		seedDeadSession();

		const result = await runCli(["me"], {
			...noTerminal(),
			NEON_API_KEY: "a-valid-key",
		});

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("user@example.com");
		expect(oauth.refreshAttempts()).toBe(0);
	});

	it("reports the same expired session after an API 401, refreshing once", async () => {
		const before = seedDeadSession({});
		api.reject(before.access_token as string);

		const result = await runCli(["orgs", "list"], noTerminal());

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'ERROR: Not signed in: profile "DEFAULT" holds a session that has expired, and this shell has no terminal to start a browser sign-in from.',
		);
		expect(result.stderr).not.toContain("invalid_grant");
		expect(oauth.refreshAttempts()).toBe(1);
		expect(readStored()).toEqual(before);
	});

	it("starts the browser sign-in with --force-auth", async () => {
		seedDeadSession();

		const output = await untilOutput(
			forkCli(["projects", "list", "--force-auth"], noTerminal()),
			"Auth Url:",
		);

		expect(output).toContain(
			'Profile "DEFAULT" holds a session that has expired. Signing in again.',
		);
	});
});

// Each case starts `script`, the CLI, and for the sign-in a second exchange: slower than a fork.
describe("signing in from a terminal", { timeout: 30_000 }, () => {
	const node = process.execPath;
	const ptyEnv = (extra: Record<string, string> = {}) => ({
		HOME: configDir,
		PATH: join(configDir, "empty-path"),
		DISPLAY: ":0",
		NO_UPDATE_NOTIFIER: "1",
		FORCE_COLOR: "0",
		...extra,
	});
	const ptyArgs = (args: string[], oauthHost = oauth.url) => [
		node,
		cliEntry(),
		"--config-dir",
		configDir,
		"--api-host",
		api.url,
		"--oauth-host",
		oauthHost,
		"--client-id",
		"test-client",
		"--no-analytics",
		...args,
	];

	/** A browser opener that does nothing; a test that needs the page visits the URL itself. */
	const noopBrowserPath = (): string => {
		const dir = join(configDir, "browser-path");
		mkdirSync(dir, { recursive: true });
		for (const opener of ["open", "xdg-open"]) {
			writeFileSync(join(dir, opener), "#!/bin/sh\nexit 0\n", {
				mode: 0o755,
			});
		}
		return dir;
	};

	// The `!` shells of OpenCode, Kilo, Gemini CLI, Qwen Code, and Copilot CLI set the same
	// marker on commands a person types, so the marker cannot say nobody is watching.
	it.each([
		["a coding agent", { CURSOR_AGENT: "1" }],
		["the OpenCode `!` shell", { OPENCODE: "1" }],
		["the Kilo `!` shell", { KILO: "1", OPENCODE: "1" }],
		["the Gemini CLI `!` shell", { GEMINI_CLI: "1" }],
		["the Qwen Code `!` shell", { QWEN_CODE: "1" }],
		["the Copilot CLI `!` shell", { COPILOT_CLI: "1" }],
	])("starts the browser sign-in for %s, printing the Auth Url", async (_, marker) => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.revoke(before.refresh_token as string);

		const output = await untilOutput(
			spawnInPty(ptyArgs(["projects", "list"]), ptyEnv(marker)),
			AUTH_URL_LINE,
		);

		expect(output).toContain(
			'Profile "DEFAULT" holds a session that has expired. Signing in again.',
		);
		expect(output).toContain(
			"Finish signing in to Neon in a browser on this machine.",
		);
		expect(output).not.toContain("Not signed in");
	});

	it("starts the browser sign-in for a coding agent with no stored credential", async () => {
		const output = await untilOutput(
			spawnInPty(
				ptyArgs(["projects", "list"]),
				ptyEnv({ CURSOR_AGENT: "1" }),
			),
			AUTH_URL_LINE,
		);

		expect(output).toContain(
			"Finish signing in to Neon in a browser on this machine.",
		);
	});

	it("refuses the browser sign-in in CI, even with a terminal", async () => {
		const before = seedCredentials({ expires_at: Date.now() - 1000 });
		oauth.revoke(before.refresh_token as string);

		const result = await untilExit(
			spawnInPty(
				ptyArgs(["projects", "list"]),
				ptyEnv({ CI: "true", CURSOR_AGENT: "1" }),
			),
		);

		expect(result.code).toBe(1);
		expect(result.output.replace(/\r/g, "")).toContain(
			'ERROR: Cannot run interactive auth in CI. Profile "DEFAULT" holds a session that has expired.\nSet NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.',
		);
		expect(result.output).not.toContain("Auth Url:");
		expect(readStored()).toEqual(before);
	});

	it("still starts the browser sign-in for a coding agent when the session has no refresh token", async () => {
		seedCredentials({
			expires_at: Date.now() - 1000,
			refresh_token: undefined,
		});

		const output = await untilOutput(
			spawnInPty(
				ptyArgs(["projects", "list"]),
				ptyEnv({ CURSOR_AGENT: "1" }),
			),
			"Auth Url:",
		);

		expect(output).toContain(
			"Finish signing in to Neon in a browser on this machine.",
		);
	});

	describe("signing a person in again", () => {
		let browserOauth: OAuth2Server;
		const rejectRefresh = (
			response: MutableResponse,
			req: { body?: { grant_type?: unknown } },
		) => {
			if (req.body?.grant_type !== "refresh_token") return;
			response.statusCode = 400;
			response.body = {
				error: "invalid_grant",
				error_description: "The refresh token is revoked.",
			};
		};

		beforeEach(async () => {
			browserOauth = await startOauthServer();
			browserOauth.service.on("beforeResponse", rejectRefresh);
		});

		afterEach(async () => {
			browserOauth.service.off("beforeResponse", rejectRefresh);
			await browserOauth.stop();
		});

		it("finishes the sign-in and then runs the command", async () => {
			const before = seedCredentials({ expires_at: Date.now() - 1000 });
			const child = spawnInPty(
				ptyArgs(
					["orgs", "list", "--output", "json"],
					`http://localhost:${browserOauth.address().port}`,
				),
				ptyEnv({ PATH: noopBrowserPath() }),
			);
			const exited = untilExit(child);

			const output = await untilOutput(child, AUTH_URL_LINE, {
				kill: false,
			});
			expect(output).toContain(
				'Profile "DEFAULT" holds a session that has expired. Signing in again.',
			);
			await visitLikeABrowser(output);
			const result = await exited;

			expect(result.code).toBe(0);
			expect(result.output).toContain("Auth complete (profile DEFAULT)");
			expect(result.output).toContain("[]");
			const after = readStored();
			expect(after.access_token).not.toBe(before.access_token);
			expect(after.refresh_token).toEqual(expect.any(String));
			expect(after.refresh_token).not.toBe(before.refresh_token);
		});
	});

	it("runs the subcommand with its original arguments after an SSO step-up", async () => {
		seedCredentials();
		api.addBranch({
			id: "br-ci-run-1",
			name: "ci-run",
			project_id: "p-ci",
		});
		api.requireSsoStepUp("https://console.local/sso-step-up/org-1");
		const child = spawnInPty(
			ptyArgs([
				"branches",
				"delete",
				"ci-run",
				"--project-id",
				"p-ci",
				"--output",
				"json",
			]),
			ptyEnv({ PATH: noopBrowserPath() }),
			{ input: true },
		);
		const exited = untilExit(child);

		await untilOutput(child, "Press Enter once you've completed", {
			kill: false,
		});
		child.stdin?.end("\r");
		const result = await exited;

		expect(result.output).not.toContain("Not enough non-option arguments");
		expect(result.code).toBe(0);
		expect(api.deletedBranches()).toEqual(["p-ci/br-ci-run-1"]);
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
		expect(result.stdout).toContain("Authenticate to use it:");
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
		expect(result.stderr).toContain(
			"Project 'proj-1' was not found, or the Neon account signed in to profile",
		);
	});
});
