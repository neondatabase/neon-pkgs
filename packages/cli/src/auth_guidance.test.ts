import { describe, expect, it } from "vitest";
import {
	type AuthAudience,
	authAudience,
	canSignInUnattended,
	signInGuidance,
} from "./auth_context.js";
import { isAgentContext, remoteSession } from "./env.js";

const KEYS = "https://console.neon.tech/app/settings/api-keys";
const terminal: AuthAudience = { kind: "terminal" };
const agent: AuthAudience = { kind: "agent" };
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
	claimCreate: "neon claim create",
};

describe("signInGuidance", () => {
	it("lists sign-in, a saved key, and Claimable Neon at a terminal", () => {
		expect(signInGuidance({ ...defaults, audience: terminal })).toBe(
			[
				"Sign in with a browser on this machine: `neon login`",
				`Or use an API key: create one at ${KEYS}, then set NEON_API_KEY or save it: \`echo "$KEY" | neon profile create DEFAULT --api-key -\``,
				"Or create a temporary project without an account: `neon claim create` (it expires in 72 hours unless claimed)",
			].join("\n"),
		);
	});

	it("leaves out Claimable Neon for a linked directory or an expired session", () => {
		expect(
			signInGuidance({
				...defaults,
				claimCreate: undefined,
				audience: terminal,
			}),
		).not.toContain("claim create");
	});

	it("prints the caller's claim create command verbatim", () => {
		expect(
			signInGuidance({
				...defaults,
				claimCreate:
					"neon claim create --project-name 'my app' --region-id aws-eu-central-1",
				audience: terminal,
			}).split("\n"),
		).toContain(
			"Or create a temporary project without an account: `neon claim create --project-name 'my app' --region-id aws-eu-central-1` (it expires in 72 hours unless claimed)",
		);
	});

	it("names an explicitly selected profile in every command", () => {
		const text = signInGuidance({
			...defaults,
			profile: "work",
			explicitProfile: true,
			claimCreate: undefined,
			audience: terminal,
		});
		expect(text).toContain("`neon login --profile work`");
		expect(text).toContain("neon profile create work --api-key -");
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
				claimCreate: undefined,
				audience: ci,
			}),
		).toBe(
			`Save an API key from ${KEYS} to this profile: \`echo "$KEY" | neon profile create work --api-key -\``,
		);
	});

	it("uses the caller's commands, for init's --config-dir and rotate-key's --mint", () => {
		const text = signInGuidance({
			...defaults,
			claimCreate: undefined,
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
