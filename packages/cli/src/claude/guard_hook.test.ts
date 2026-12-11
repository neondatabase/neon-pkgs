import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { GUARD_WARNING, guardHookSource } from "./guard_hook.js";

const EXPECTED = "https://br-x-api.ai.example/anthropic";

const writeGuard = () => {
	const dir = mkdtempSync(join(tmpdir(), "neon-claude-guard-"));
	const script = join(dir, "session-start.mjs");
	writeFileSync(script, guardHookSource(`${EXPECTED}/`));
	return { dir, script };
};

const runGuard = (
	script: string,
	env: Record<string, string>,
	input: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> =>
	new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [script], {
			env: { PATH: process.env.PATH, ...env },
			stdio: "pipe",
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("error", reject);
		child.on("exit", (code) => resolve({ stdout, stderr, code }));
		child.stdin.end(input);
	});

const START = JSON.stringify({
	session_id: "sess-42",
	hook_event_name: "SessionStart",
	source: "startup",
});

describe("the SessionStart guard (C1)", () => {
	test("silent when Claude Code uses the launch's gateway, and remembers the session", async () => {
		const { dir, script } = writeGuard();
		const result = await runGuard(
			script,
			{ ANTHROPIC_BASE_URL: `${EXPECTED}/` },
			START,
		);
		expect(result).toEqual({ stdout: "", stderr: "", code: 0 });
		const session = join(dir, "session.json");
		expect(JSON.parse(readFileSync(session, "utf8"))).toEqual({
			session_id: "sess-42",
		});
		expect(statSync(session).mode & 0o777).toBe(0o600);
	});

	test.for([
		["another base URL", { ANTHROPIC_BASE_URL: "https://api.example.com" }],
		["no base URL", {}],
	] as const)("warns the user and the model with %s", async ([, env]) => {
		const { script } = writeGuard();
		const result = await runGuard(script, { ...env }, START);
		expect(result.code).toBe(0);
		const output = JSON.parse(result.stdout);
		expect(output).toEqual({
			systemMessage: GUARD_WARNING,
			hookSpecificOutput: {
				hookEventName: "SessionStart",
				additionalContext: expect.stringContaining(GUARD_WARNING),
			},
		});
		expect(result.stdout).not.toContain("api.example.com");
	});

	test("bad stdin still checks", async () => {
		const { script } = writeGuard();
		const result = await runGuard(script, {}, "nope");
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout).systemMessage).toBe(GUARD_WARNING);
	});
});
