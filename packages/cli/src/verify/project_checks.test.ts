import { describe, expect, test } from "vitest";
import { runProjectChecks } from "./project_checks.js";

describe("runProjectChecks", () => {
	const node = (script: string, env: Record<string, string> = {}) =>
		runProjectChecks(process.cwd(), env, ["node", "-e", script]);

	test("reports the exit code or the signal of the command", async () => {
		expect(await node("process.exit(3)")).toMatchObject([
			{ status: "fail", reason: "exited with 3" },
		]);
		expect(
			await node("process.kill(process.pid, 'SIGKILL')"),
		).toMatchObject([{ status: "fail", reason: "exited with SIGKILL" }]);
	});

	test("rejects when the command can't start", async () => {
		const tooLong = "x".repeat(4 * 1024 * 1024);
		await expect(node("", { TOO_LONG: tooLong })).rejects.toThrow(
			"Could not start the project's checks.",
		);
	});
});
