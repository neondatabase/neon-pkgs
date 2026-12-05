/**
 * A stored OAuth session the real authorization server will not refresh. A refresh token it
 * never issued gets the same `invalid_grant` as a revoked one, so a scratch config directory
 * reproduces an expired sign-in without a browser.
 *
 * Every run pipes stdio, so no stream is a terminal and the CLI must never start a sign-in.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireApiKey } from "@neon/e2e-harness";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orgArgs, runCli } from "./helpers.js";

let configDir = "";
const credentialsFile = () => join(configDir, "credentials.json");

const seedSession = (expiresAt: number): string => {
	const stored = JSON.stringify({
		type: "oauth",
		access_token: "neon-e2e-expired-access-token",
		refresh_token: `neon-e2e-unknown-refresh-token-${Date.now()}`,
		expires_at: expiresAt,
	});
	writeFileSync(credentialsFile(), stored, { mode: 0o600 });
	return stored;
};

/** Signed in only through the stored session: no key, no profile from the environment. */
const sessionOnly = (ci: boolean) => ({
	configDir,
	apiKey: null,
	env: {
		NEON_API_KEY: undefined,
		NEON_PROFILE: undefined,
		CI: ci ? "true" : "",
		// Linux without a display, or an SSH session, reads as remote and changes the guidance.
		DISPLAY: ":0",
		SSH_CONNECTION: undefined,
		SSH_CLIENT: undefined,
		SSH_TTY: undefined,
	},
});

beforeEach(() => {
	configDir = mkdtempSync(join(tmpdir(), "neon-e2e-session-"));
});

afterEach(() => {
	rmSync(configDir, { recursive: true, force: true });
});

describe("e2e — an expired session against the real authorization server", () => {
	it("tells a shell with no terminal how to sign in again", async () => {
		const stored = seedSession(Date.now() - 60_000);

		const result = await runCli(
			["projects", "list", ...orgArgs()],
			sessionOnly(false),
		);

		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain(
			[
				'ERROR: Not signed in: profile "DEFAULT" holds a session that has expired, and this shell has no terminal to start a browser sign-in from.',
				"Sign in with a browser on this machine: `neon login`",
			].join("\n"),
		);
		expect(result.stderr).not.toContain("Auth Url:");
		expect(readFileSync(credentialsFile(), "utf8")).toBe(stored);
	});

	it("reports the same state when the API rejects an unexpired access token", async () => {
		seedSession(Date.now() + 3_600_000);

		const result = await runCli(
			["projects", "list", ...orgArgs()],
			sessionOnly(false),
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Not signed in: profile "DEFAULT" holds a session that has expired',
		);
		expect(result.stderr).not.toContain("invalid_grant");
	});

	it("points CI at NEON_API_KEY", async () => {
		seedSession(Date.now() - 60_000);

		const result = await runCli(
			["projects", "list", ...orgArgs()],
			sessionOnly(true),
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			[
				'Cannot run interactive auth in CI. Profile "DEFAULT" holds a session that has expired.',
				"Set NEON_API_KEY to an API key from https://console.neon.tech/app/settings/api-keys.",
			].join("\n"),
		);
	});

	it("makes `neon me` answer signed out", async () => {
		seedSession(Date.now() - 60_000);

		const result = await runCli(["me"], sessionOnly(false));

		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(
			/^Not signed in: profile "DEFAULT" holds a session that has expired\.\n/,
		);
	});

	it("leaves NEON_API_KEY in charge when no --profile is passed", async () => {
		seedSession(Date.now() - 60_000);

		const result = await runCli(["projects", "list", ...orgArgs()], {
			configDir,
			apiKey: null,
			env: { NEON_API_KEY: requireApiKey(), NEON_PROFILE: undefined },
		});

		expect(result.code).toBe(0);
		expect(() => JSON.parse(result.stdout)).not.toThrow();
	});
});
