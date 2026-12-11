import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { describe, expect, test } from "vitest";

import { createLaunchDir, exitCodeFor, spawnClaude } from "./launch.js";

describe("exitCodeFor", () => {
	test("a normal exit keeps its code", () => {
		expect(exitCodeFor(0, null)).toBe(0);
		expect(exitCodeFor(3, null)).toBe(3);
	});

	test("a signal exits 128 + n", () => {
		expect(exitCodeFor(null, "SIGINT")).toBe(130);
		expect(exitCodeFor(null, "SIGTERM")).toBe(143);
	});
});

describe("createLaunchDir", () => {
	test("writes private files and removes the whole dir", async () => {
		const dir = await createLaunchDir();
		expect(dir.path.startsWith(tmpdir())).toBe(true);
		const file = await dir.writePrivateFile("settings.json", "{}");
		expect(dirname(file)).toBe(dir.path);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(dir.path).mode & 0o777).toBe(0o700);
		await dir.remove();
		expect(existsSync(dir.path)).toBe(false);
		// Removing twice is harmless: signal and normal exit can both reach it.
		await dir.remove();
	});
});

describe("spawnClaude", () => {
	test("resolves with the child's exit code and passes env", async () => {
		const code = await spawnClaude(
			process.execPath,
			["-e", "process.exit(process.env.WANT === 'yes' ? 4 : 1)"],
			{ ...process.env, WANT: "yes" },
			{ stdio: "ignore" },
		);
		expect(code).toBe(4);
	});

	test("a child killed by a signal resolves 128 + n", async () => {
		const code = await spawnClaude(
			process.execPath,
			["-e", "process.kill(process.pid, 'SIGTERM')"],
			process.env,
			{ stdio: "ignore" },
		);
		expect(code).toBe(143);
	});

	test("a binary that can't start rejects", async () => {
		await expect(
			spawnClaude("/nonexistent/claude", [], process.env, {
				stdio: "ignore",
			}),
		).rejects.toThrow(/ENOENT/);
	});
});
