import { describe, expect, it } from "vitest";
import {
	type AuthAudience,
	authAudience,
	canSignInUnattended,
	signInGuidance,
	signInStartedMessage,
} from "./auth_context.js";
import { isAgentContext, remoteSession } from "./env.js";

const KEYS = "https://console.neon.tech/app/settings/api-keys";
const terminal: AuthAudience = { kind: "terminal" };
const agent: AuthAudience = { kind: "agent" };
const ssh: AuthAudience = { kind: "remote", session: "ssh", agent: false };
const ci: AuthAudience = { kind: "ci" };

describe("isAgentContext", () => {
	it("is false for a person at a terminal", () => {
		expect(isAgentContext({}, true)).toBe(false);
	});

	it("is true for a detected coding agent, even with a terminal", () => {
		expect(isAgentContext({ CURSOR_AGENT: "1" }, true)).toBe(true);
	});

	it("is true when no stdio stream has a terminal", () => {
		expect(isAgentContext({}, false)).toBe(true);
	});
});

describe("remoteSession", () => {
	it("names an SSH session from any of the variables sshd sets", () => {
		for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) {
			expect(remoteSession({ [name]: "x" }, "darwin")).toBe("ssh");
		}
	});

	it("names Linux with no display, as in containers and cloud sandboxes", () => {
		expect(remoteSession({}, "linux")).toBe("no-display");
		expect(remoteSession({ DISPLAY: ":0" }, "linux")).toBeUndefined();
		expect(
			remoteSession({ WAYLAND_DISPLAY: "wayland-0" }, "linux"),
		).toBeUndefined();
	});

	it("treats WSL as local, because it opens the Windows browser", () => {
		expect(
			remoteSession({ WSL_DISTRO_NAME: "Ubuntu" }, "linux"),
		).toBeUndefined();
	});

	it("treats a bridged BROWSER as local, as editors' remote sessions set it", () => {
		expect(
			remoteSession(
				{ BROWSER: "/vscode/helpers/browser.sh", SSH_CONNECTION: "x" },
				"linux",
			),
		).toBeUndefined();
	});

	it("is local on macOS and Windows without SSH", () => {
		expect(remoteSession({}, "darwin")).toBeUndefined();
		expect(remoteSession({}, "win32")).toBeUndefined();
	});
});

describe("authAudience", () => {
	it("puts CI first, unless --force-auth allows a sign-in there", () => {
		expect(
			authAudience({
				env: { CI: "true", SSH_CONNECTION: "x", CURSOR_AGENT: "1" },
				terminal: true,
				platform: "darwin",
			}),
		).toEqual(ci);
		expect(
			authAudience({
				env: { CI: "true" },
				terminal: true,
				platform: "darwin",
				forceAuth: true,
			}),
		).toEqual(terminal);
	});

	it("puts a remote session before an agent, and remembers the agent", () => {
		expect(
			authAudience({
				env: { SSH_CONNECTION: "x", CURSOR_AGENT: "1" },
				terminal: false,
				platform: "darwin",
			}),
		).toEqual({ kind: "remote", session: "ssh", agent: true });
	});

	it("reads a pipe without an agent marker as an agent, like isAgentContext", () => {
		expect(
			authAudience({ env: {}, terminal: false, platform: "darwin" }),
		).toEqual(agent);
		expect(
			authAudience({ env: {}, terminal: true, platform: "darwin" }),
		).toEqual(terminal);
	});
});

describe("canSignInUnattended", () => {
	const local = { platform: "darwin" as const };

	it("is true only for a known coding agent on this machine outside CI", () => {
		expect(
			canSignInUnattended({ ...local, env: { CURSOR_AGENT: "1" } }),
		).toBe(true);
	});

	it("is false for a terminal or a script without an agent marker", () => {
		expect(canSignInUnattended({ ...local, env: {} })).toBe(false);
	});

	it("is false in CI and in a remote session, even for an agent", () => {
		expect(
			canSignInUnattended({
				...local,
				env: { CURSOR_AGENT: "1", CI: "true" },
			}),
		).toBe(false);
		expect(
			canSignInUnattended({
				...local,
				env: { CURSOR_AGENT: "1", SSH_CONNECTION: "x" },
			}),
		).toBe(false);
		expect(
			canSignInUnattended({
				platform: "linux",
				env: { CURSOR_AGENT: "1" },
			}),
		).toBe(false);
	});
});

const defaults = {
	cli: "neon",
	profile: "DEFAULT",
	explicitProfile: false,
	offerClaimable: true,
};

describe("signInGuidance", () => {
	it("lists sign-in, a saved key, and Claimable Neon at a terminal", () => {
		expect(signInGuidance({ ...defaults, audience: terminal })).toBe(
			[
				"Sign in with a browser on this machine: `neon login`",
				`Or create an API key in any browser at ${KEYS} and save it: \`echo "$KEY" | neon profile create DEFAULT --api-key -\``,
				"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
			].join("\n"),
		);
	});

	it("leaves out Claimable Neon for a linked directory or an expired session", () => {
		expect(
			signInGuidance({
				...defaults,
				offerClaimable: false,
				audience: terminal,
			}),
		).not.toContain("claim create");
	});

	it("names an explicitly selected profile in every command", () => {
		const text = signInGuidance({
			...defaults,
			profile: "work",
			explicitProfile: true,
			offerClaimable: false,
			audience: terminal,
		});
		expect(text).toContain("`neon login --profile work`");
		expect(text).toContain("neon profile create work --api-key -");
	});

	it("tells an agent to relay the sign-in URL and keep keys out of chat", () => {
		expect(
			signInGuidance({
				...defaults,
				offerClaimable: false,
				audience: agent,
			}),
		).toBe(
			[
				"Sign in with a browser on this machine: `neon login` prints an Auth Url and waits up to 10 minutes. A coding agent runs it in the background and gives the user the URL.",
				`Or use an API key: the user creates one at ${KEYS} and sets NEON_API_KEY where this agent runs commands. Never paste a key into chat.`,
			].join("\n"),
		);
	});

	it("tells an agent to save a key on an explicit profile, which NEON_API_KEY would not reach", () => {
		const text = signInGuidance({
			...defaults,
			profile: "work",
			explicitProfile: true,
			offerClaimable: false,
			audience: agent,
		});
		expect(text).toContain("neon profile create work --api-key -");
		expect(text).not.toContain("NEON_API_KEY");
	});

	it("leads with an API key in an SSH session", () => {
		expect(
			signInGuidance({
				...defaults,
				offerClaimable: false,
				audience: ssh,
			}),
		).toBe(
			[
				`This is an SSH session. Use an API key: create one in any browser at ${KEYS}, then set NEON_API_KEY in this environment (as a secret in a cloud sandbox) or save it: \`echo "$KEY" | neon profile create DEFAULT --api-key -\`.`,
				"Or sign in with a browser on this machine: `neon login` (from another machine, only through a forwarded port)",
			].join("\n"),
		);
	});

	it("adds the chat warning for an agent in a remote session", () => {
		expect(
			signInGuidance({
				...defaults,
				offerClaimable: false,
				audience: {
					kind: "remote",
					session: "no-display",
					agent: true,
				},
			}),
		).toMatch(
			/^This Linux session has no display\. .* Never paste a key into chat\.$/m,
		);
	});

	it("points CI at NEON_API_KEY, where browser sign-in is refused", () => {
		expect(signInGuidance({ ...defaults, audience: ci })).toBe(
			[
				`Set NEON_API_KEY to an API key from ${KEYS}.`,
				"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
			].join("\n"),
		);
	});

	it("saves the key on a selected profile in CI, where NEON_API_KEY would not apply", () => {
		expect(
			signInGuidance({
				...defaults,
				profile: "work",
				explicitProfile: true,
				offerClaimable: false,
				audience: ci,
			}),
		).toBe(
			`Save an API key from ${KEYS} to this profile: \`echo "$KEY" | neon profile create work --api-key -\``,
		);
	});

	it("uses the caller's commands, for init's --config-dir and rotate-key's --mint", () => {
		const text = signInGuidance({
			...defaults,
			offerClaimable: false,
			audience: terminal,
			commands: {
				signIn: "neon profile create DEFAULT --mint",
				saveKey:
					'echo "$KEY" | neon profile create DEFAULT --api-key - --config-dir /c',
			},
		});
		expect(text).toContain("`neon profile create DEFAULT --mint`");
		expect(text).toContain("--api-key - --config-dir /c`");
	});
});

describe("signInStartedMessage", () => {
	const started = (audience: AuthAudience) =>
		signInStartedMessage({
			...defaults,
			audience,
			authUrl: "https://oauth.example/auth?x=1",
			timeoutMinutes: 10,
		});

	it("asks a person to finish in the browser and lists an API key as the alternative", () => {
		expect(started(terminal)).toBe(
			[
				"Finish signing in to Neon in your browser. Waiting up to 10 minutes.",
				"Auth Url: https://oauth.example/auth?x=1",
				"",
				"Other ways to authenticate (press Ctrl+C to stop this sign-in):",
				`  API key: create one at ${KEYS}, then set NEON_API_KEY or save it: \`echo "$KEY" | neon profile create DEFAULT --api-key -\``,
			].join("\n"),
		);
	});

	it("tells a coding agent to keep the command running and relay the URL", () => {
		const text = started(agent);
		expect(text).toContain(
			"Coding agent: keep this command running and give the user the Auth Url.",
		);
		expect(text).toContain(
			"Other ways to authenticate (stop this command first):",
		);
		expect(text).toContain("Never paste a key into chat.");
	});

	it("says a remote sign-in needs a browser here or a forwarded port", () => {
		const text = started(ssh);
		expect(text.split("\n")[0]).toBe(
			"This is an SSH session. The sign-in redirects to 127.0.0.1 on this machine, so it finishes only in a browser here or through a forwarded port. Waiting up to 10 minutes.",
		);
		expect(text).toContain("Auth Url: https://oauth.example/auth?x=1");
	});

	it("keeps the Auth Url on its own line for every audience", () => {
		for (const audience of [terminal, agent, ssh]) {
			expect(started(audience).split("\n")).toContain(
				"Auth Url: https://oauth.example/auth?x=1",
			);
		}
	});
});
