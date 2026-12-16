/**
 * The auth guidance each environment gets from the built CLI: a person at a terminal, a coding
 * agent or script with no terminal, an SSH session, and CI. Every case forks `dist/index.js` with
 * an explicit environment, so the developer's own agent markers, SSH session, and credentials
 * cannot reach it. PATH holds only a no-op browser opener.
 */

import { type ChildProcess, fork } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuth2Server } from "oauth2-mock-server";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { matchErrorCode } from "./errors.js";
import { test } from "./test_utils/fixtures.js";
import {
	type NeonApiServer,
	startNeonApiServer,
} from "./test_utils/neon_api_server.js";
import { startOauthServer } from "./test_utils/oauth_server.js";
import { spawnInPty } from "./test_utils/pty.js";

const cliEntry = () => join(process.cwd(), "./dist/index.js");
const KEYS = "https://console.neon.tech/app/settings/api-keys";
const SSH = { SSH_CONNECTION: "203.0.113.1 50000 198.51.100.2 22" };

let oauth: OAuth2Server;
let api: NeonApiServer;
let root = "";
let configDir = "";
let cwd = "";
let browserPath = "";
const running = new Set<ChildProcess>();

beforeEach(async () => {
	oauth = await startOauthServer();
	api = await startNeonApiServer();
	root = mkdtempSync(join(tmpdir(), "neon-auth-guidance-"));
	configDir = join(root, "config");
	cwd = join(root, "project");
	browserPath = join(root, "bin");
	for (const dir of [configDir, cwd, browserPath]) mkdirSync(dir);
	for (const opener of ["open", "xdg-open"]) {
		writeFileSync(join(browserPath, opener), "#!/bin/sh\nexit 0\n", {
			mode: 0o755,
		});
	}
});

afterEach(async () => {
	for (const child of running) child.kill("SIGKILL");
	running.clear();
	rmSync(root, { recursive: true, force: true });
	await Promise.all([oauth.stop(), api.stop()]);
});

const hostArgs = (apiHost = api.url) => [
	"--config-dir",
	configDir,
	"--api-host",
	apiHost,
	"--oauth-host",
	`http://localhost:${oauth.address().port}`,
	"--client-id",
	"test-client",
	"--no-analytics",
];

/** A local machine with a display and no agent marker, CI, or SSH session. */
const baseEnv = (extra: Record<string, string> = {}) => ({
	PATH: browserPath,
	HOME: root,
	DISPLAY: ":0",
	NO_UPDATE_NOTIFIER: "1",
	FORCE_COLOR: "0",
	...extra,
});

/** Every stdio stream is a pipe, as in a coding agent's shell. */
const forkCli = (
	args: string[],
	env: Record<string, string>,
	apiHost?: string,
): ChildProcess => {
	const child = fork(cliEntry(), [...hostArgs(apiHost), ...args], {
		stdio: "pipe",
		cwd,
		env: baseEnv(env),
	});
	running.add(child);
	return child;
};

const inPty = (args: string[], env: Record<string, string> = {}) => {
	const child = spawnInPty(
		[process.execPath, cliEntry(), ...hostArgs(), ...args],
		baseEnv(env),
	);
	running.add(child);
	return child;
};

const collect = (child: ChildProcess) => {
	let all = "";
	const append = (d: Buffer) => {
		all += d.toString().replace(/\r/g, "");
	};
	child.stdout?.on("data", append);
	child.stderr?.on("data", append);
	return () => all;
};

const untilExit = (child: ChildProcess) => {
	const read = collect(child);
	return new Promise<{ code: number; output: string }>((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`did not exit within 30s: ${read()}`));
		}, 30_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			running.delete(child);
			resolve({ code: code ?? -1, output: read() });
		});
	});
};

/** The whole URL line: output arrives in chunks. */
const AUTH_URL_LINE = /Auth Url: \S+\n/;

/** Output up to the printed sign-in URL. The child keeps waiting for the callback. */
const untilSignInStarts = (child: ChildProcess) => {
	const read = collect(child);
	return new Promise<string>((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`no Auth Url within 30s: ${read()}`));
		}, 30_000);
		const check = () => {
			if (!AUTH_URL_LINE.test(read())) return;
			clearTimeout(timer);
			// The rest of the message arrives in the same write; wait for its last line.
			setTimeout(() => resolve(read()), 200);
		};
		child.stdout?.on("data", check);
		child.stderr?.on("data", check);
		child.on("close", (code) => {
			clearTimeout(timer);
			if (!AUTH_URL_LINE.test(read())) {
				reject(
					new Error(`exited ${code} before an Auth Url: ${read()}`),
				);
			}
		});
	});
};

const visitLikeABrowser = async (output: string): Promise<void> => {
	const url = /Auth Url: (\S+)/.exec(output)?.[1];
	if (!url) throw new Error(`No Auth Url in: ${output}`);
	const authorize = await fetch(url, { redirect: "manual" });
	const callback = authorize.headers.get("location");
	if (!callback) throw new Error("The authorize step did not redirect");
	expect((await fetch(callback)).status).toBe(200);
};

describe("neon login", () => {
	test("asks a person at a terminal to finish in the browser and names the API key alternative", async () => {
		const output = await untilSignInStarts(inPty(["login"]));

		expect(output).toContain(
			"Finish signing in to Neon in your browser. Waiting up to 10 minutes.",
		);
		expect(output).toContain(
			"Other ways to authenticate (press Ctrl+C to stop this sign-in):",
		);
		expect(output).toContain(
			`  API key: create one at ${KEYS}, then set NEON_API_KEY or save it: \`echo "$KEY" | neon profile create DEFAULT --api-key -\``,
		);
		expect(output).not.toContain("Coding agent:");
	});

	test("tells a coding agent with no terminal to relay the URL and keep keys out of chat", async () => {
		const output = await untilSignInStarts(forkCli(["login"], {}));

		expect(output).toContain(
			"Finish signing in to Neon in a browser on this machine. Waiting up to 10 minutes.",
		);
		expect(output).toContain(
			"Coding agent: keep this command running and give the user the Auth Url.",
		);
		expect(output).toContain(
			"Other ways to authenticate (stop this command first):",
		);
		expect(output).toContain("Never paste a key into chat.");
	});

	test("names the profile it signs in to in the key alternative", async () => {
		const output = await untilSignInStarts(
			forkCli(["login", "--profile", "work"], {}),
		);

		expect(output).toContain("neon profile create work --api-key -");
		expect(output).not.toContain("NEON_API_KEY");
	});

	test("says an SSH sign-in needs a browser on this machine or a forwarded port, and still waits", async () => {
		const child = inPty(["login"], SSH);
		const output = await untilSignInStarts(child);

		expect(output).toContain(
			"This is an SSH session. The sign-in redirects to 127.0.0.1 on this machine, so it finishes only in a browser here or through a forwarded port.",
		);
		expect(output).toContain(
			"then set NEON_API_KEY in this environment (as a secret in a cloud sandbox)",
		);
		expect(child.exitCode).toBeNull();
	});

	test("treats an SSH session with a bridged BROWSER as local", async () => {
		const output = await untilSignInStarts(
			inPty(["login"], { ...SSH, BROWSER: "/editor/browser.sh" }),
		);

		expect(output).toContain("Finish signing in to Neon in your browser.");
		expect(output).not.toContain("SSH session");
	});

	test("still refuses CI with the key to set", async () => {
		const result = await untilExit(forkCli(["login"], { CI: "true" }));

		expect(result.code).toBe(1);
		expect(result.output).toContain(
			`ERROR: Cannot run interactive auth in CI. Set NEON_API_KEY to an API key from ${KEYS}.`,
		);
		expect(result.output).not.toContain("Auth Url:");
	});
});

describe("a command with no credential", () => {
	test("tells an agent shell with no terminal how to authenticate, without starting a sign-in", async () => {
		const result = await untilExit(forkCli(["projects", "list"], {}));

		expect(result.code).toBe(1);
		expect(result.output).not.toContain("Auth Url:");
		const message = result.output.replace(/^ERROR: /, "");
		expect(matchErrorCode(message)).toBe("NOT_SIGNED_IN");
		expect(message).toContain(
			"Sign in with a browser on this machine: `neon login` prints an Auth Url and waits up to 10 minutes. A coding agent runs it in the background and gives the user the URL.",
		);
		expect(message).toContain(
			`Or use an API key: the user creates one at ${KEYS}, then sets NEON_API_KEY where this command runs, or saves it in their own terminal: \`echo "$KEY" | neon profile create DEFAULT --api-key -\`. Never paste a key into chat.`,
		);
	});

	test("leads with an API key in an SSH session", async () => {
		const result = await untilExit(forkCli(["projects", "list"], SSH));

		expect(result.code).toBe(1);
		expect(result.output).toContain(
			`This is an SSH session. Use an API key: create one in any browser at ${KEYS}`,
		);
	});

	test("never prints a rejected NEON_API_KEY", async () => {
		api.rejectAll(true);
		const result = await untilExit(
			forkCli(["me"], { NEON_API_KEY: "napi_sentinel_value_1234" }),
		);

		expect(result.code).toBe(1);
		expect(result.output).toContain(
			"Authentication failed: the Neon API rejected NEON_API_KEY.",
		);
		expect(result.output).not.toContain("napi_sentinel_value_1234");
	});
});

describe("neon init -y with no credential", () => {
	const initArgs = [
		"init",
		"-y",
		"--no-agent-setup",
		"--no-config",
		"--output",
		"table",
	];

	test("leaves sign-in as a next step for a script with no agent marker", async () => {
		const result = await untilExit(forkCli(initArgs, {}));

		expect(result.code).toBe(0);
		expect(result.output).not.toContain("Auth Url:");
		expect(result.output).toContain("Neon setup needs a next step.");
		expect(result.output).toMatch(/`neon login [^`]*` prints an Auth Url/);
		expect(result.output).toContain("neon claim create");
	});

	test("leaves sign-in as a next step for a person at a terminal", async () => {
		const result = await untilExit(inPty(initArgs));

		expect(result.code).toBe(0);
		expect(result.output).not.toContain("Auth Url:");
		expect(result.output).toMatch(
			/Sign in with a browser on this machine: `neon login [^`]*`\n/,
		);
	});

	test("signs a coding agent in as part of init", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const child = forkCli(
			[...initArgs, "--project-id", "test"],
			{ CURSOR_AGENT: "1" },
			`http://localhost:${(server.address() as AddressInfo).port}`,
		);
		const exited = untilExit(child);
		const output = await untilSignInStarts(child);

		expect(output).toContain("Signing in to Neon...");
		expect(output).toContain(
			"Coding agent: keep this command running and give the user the Auth Url.",
		);
		await visitLikeABrowser(output);
		const result = await exited;

		expect(result.code).toBe(0);
		expect(result.output).toContain("Auth complete (profile DEFAULT)");
		expect(result.output).not.toContain("Neon setup needs a next step.");
		expect(JSON.parse(readFileSync(join(cwd, ".neon"), "utf8"))).toEqual(
			expect.objectContaining({ projectId: "test" }),
		);
	}, 30_000);

	test("finishes the rest of init and prints the next steps when the sign-in fails", async () => {
		const child = forkCli(initArgs, { CURSOR_AGENT: "1" });
		const exited = untilExit(child);
		const output = await untilSignInStarts(child);
		const authUrl = new URL(/Auth Url: (\S+)/.exec(output)?.[1] ?? "");
		const callback = new URL(
			authUrl.searchParams.get("redirect_uri") ?? "",
		);
		callback.searchParams.set("error", "access_denied");
		callback.searchParams.set(
			"state",
			authUrl.searchParams.get("state") ?? "",
		);
		await fetch(callback);
		const result = await exited;

		expect(result.code).toBe(1);
		expect(result.output).toContain("Neon setup failed.");
		expect(result.output).toContain("Then link a project:");
		expect(result.output).toContain(
			"ERROR: The Neon authorization server rejected the sign-in: access_denied.",
		);
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	test("counts the sign-in when --mcp-auth api-key mints the MCP key afterwards", async ({
		runMockServer,
	}) => {
		const server = await runMockServer("main");
		const child = forkCli(
			[
				"init",
				"-y",
				"--agent",
				"cursor",
				"--mcp-auth",
				"api-key",
				"--no-config",
				"--project-id",
				"test",
				"--output",
				"table",
			],
			{ CURSOR_AGENT: "1" },
			`http://localhost:${(server.address() as AddressInfo).port}`,
		);
		const exited = untilExit(child);
		await visitLikeABrowser(await untilSignInStarts(child));
		const result = await exited;

		expect(result.output).toContain("Auth complete (profile DEFAULT)");
		expect(result.output).toContain("Minted API key neon-cli-mcp-");
		expect(result.output).not.toContain(
			"minting its API key needs a signed-in CLI",
		);
	});

	test("still reports a signed-out MCP key mint in an already-linked directory, without signing in", async () => {
		writeFileSync(
			join(cwd, ".neon"),
			JSON.stringify({ projectId: "test", branch: "main" }),
		);
		const result = await untilExit(
			forkCli(
				[
					"init",
					"-y",
					"--agent",
					"cursor",
					"--mcp-auth",
					"api-key",
					"--no-config",
					"--output",
					"table",
				],
				{ CURSOR_AGENT: "1" },
			),
		);

		expect(result.code).toBe(1);
		expect(result.output).not.toContain("Auth Url:");
		expect(result.output).toContain(
			"minting its API key needs a signed-in CLI",
		);
	});

	test("leaves sign-in as a next step for a coding agent in CI", async () => {
		const result = await untilExit(
			forkCli(initArgs, { CURSOR_AGENT: "1", CI: "true" }),
		);

		expect(result.code).toBe(0);
		expect(result.output).not.toContain("Auth Url:");
		expect(result.output).toContain(
			`Set NEON_API_KEY to an API key from ${KEYS}.`,
		);
	});

	test("leaves sign-in as a next step for a coding agent in an SSH session", async () => {
		const result = await untilExit(
			forkCli(initArgs, { CURSOR_AGENT: "1", ...SSH }),
		);

		expect(result.code).toBe(0);
		expect(result.output).not.toContain("Auth Url:");
		expect(result.output).toContain("This is an SSH session.");
		expect(result.output).toContain("Never paste a key into chat.");
	});
});

describe("neon init -y with a stored credential it cannot read", () => {
	const linkArgs = [
		"init",
		"-y",
		"--no-agent-setup",
		"--no-config",
		"--project-id",
		"test",
		"--branch",
		"main",
		"--output",
		"table",
	];

	const writeKeyringProfile = () =>
		writeFileSync(
			join(configDir, "profiles.json"),
			JSON.stringify({
				version: 1,
				profiles: { DEFAULT: { credentials: "keyring" } },
			}),
		);

	test("fails on an unreadable keyring item instead of finishing with the link skipped", async () => {
		writeKeyringProfile();
		const result = await untilExit(forkCli(linkArgs, {}));

		expect(result.code).toBe(1);
		expect(result.output).toMatch(/ERROR: .*OS keyring/);
		expect(result.output).not.toContain("Neon setup needs a next step.");
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	test("fails on a credentials file it cannot read instead of finishing with the link skipped", async () => {
		mkdirSync(join(configDir, "credentials.json"));
		const result = await untilExit(forkCli(linkArgs, {}));

		expect(result.code).toBe(1);
		expect(result.output).toContain("EISDIR");
		expect(result.output).not.toContain("Neon setup needs a next step.");
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	test("fails on a damaged credentials file instead of signing a coding agent in", async () => {
		writeFileSync(join(configDir, "credentials.json"), "{not json", {
			mode: 0o600,
		});
		const result = await untilExit(
			forkCli(linkArgs, { CURSOR_AGENT: "1" }),
		);

		expect(result.code).toBe(1);
		expect(result.output).not.toContain("Signing in to Neon...");
		expect(result.output).not.toContain("Auth Url:");
		expect(result.output).toContain(
			`ERROR: ${join(configDir, "credentials.json")}`,
		);
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	test("fails on a damaged profiles file instead of finishing with the link skipped", async () => {
		writeFileSync(join(configDir, "profiles.json"), "{not json");
		const result = await untilExit(forkCli(linkArgs, {}));

		expect(result.code).toBe(1);
		expect(result.output).toContain(
			`ERROR: ${join(configDir, "profiles.json")} could not be read as a profiles file`,
		);
		expect(result.output).not.toContain("Authenticate the CLI");
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	test("configures MCP with OAuth on an unreadable keyring item when --mcp-auth is omitted", async () => {
		writeKeyringProfile();
		writeFileSync(join(browserPath, "npx"), "#!/bin/sh\nexit 0\n", {
			mode: 0o755,
		});
		writeFileSync(
			join(browserPath, "npm"),
			"#!/bin/sh\nprintf 'npm-version=10.9.4\\noffline=false\\nbefore=null\\nmin-release-age=null\\n'\n",
			{ mode: 0o755 },
		);
		const result = await untilExit(
			forkCli(
				[
					"init",
					"-y",
					"--no-link",
					"-a",
					"cursor",
					"--mcp-config-location",
					"project",
					"--no-config",
					"--output",
					"table",
				],
				{},
			),
		);

		expect(result.code).toBe(0);
		expect(
			JSON.parse(readFileSync(join(cwd, ".cursor", "mcp.json"), "utf8")),
		).toEqual({
			mcpServers: { Neon: { url: "https://mcp.neon.tech/mcp" } },
		});
	});
});

describe("neon profile", () => {
	test("create --mint names the profile's key command while signing in", async () => {
		const output = await untilSignInStarts(
			forkCli(["profile", "create", "work", "--mint"], {}),
		);

		expect(output).toContain("Coding agent: keep this command running");
		expect(output).toContain("neon profile create work --api-key -");
	});

	test("rotate-key with nothing stored says how to give the profile a key", async () => {
		const result = await untilExit(
			forkCli(["profile", "rotate-key", "DEFAULT"], {}),
		);

		expect(result.code).toBe(1);
		expect(result.output).toContain(
			'Profile "DEFAULT" has no usable credential to mint with.',
		);
		expect(result.output).toContain(
			"`neon profile create DEFAULT --mint` prints an Auth Url",
		);
		expect(result.output).toContain(
			'saves it in their own terminal: `echo "$KEY" | neon profile create DEFAULT --api-key -`',
		);
	});
});
