import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	uniqueProjectName,
} from "./helpers.js";

/** A region without Realtime. Pick another one when Realtime arrives there. */
const REGION = "aws-sa-east-1";

describe.sequential("e2e: a neon.ts with Realtime in a region without it", () => {
	let projectId: string;
	let cwd: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-realtime-region"),
			region: REGION,
		});
		cwd = mkdtempSync(join(tmpdir(), "neon-realtime-region-e2e-"));
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { realtime: true } };",
		);
	});

	afterAll(async () => {
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		if (projectId) await deleteProject(projectId);
	});

	it.each([
		["deploy", ["deploy", "--branch", "main"]],
		["config plan", ["config", "plan", "--branch", "main"]],
		["env pull", ["env", "pull", "--branch", "main"]],
		["checkout --create", ["checkout", "dev", "--create"]],
	])("%s names the region and the ones that have Realtime", async (_, args) => {
		const { code, stderr } = await runCli(
			[...args, "--project-id", projectId],
			{ cwd, contextFile: join(cwd, ".neon"), json: false },
		);
		expect(code).toBe(1);
		expect(stderr).toContain(
			`Realtime isn't available for project '${projectId}', which is in ${REGION}.`,
		);
		expect(stderr).toMatch(/Regions with Realtime: .*\baws-us-east-2\b/);
		expect(stderr).not.toMatch(/Regions with Realtime: .*aws-sa-east-1/);
		expect(stderr).toContain(
			"https://neon.com/docs/introduction/regions#product-availability",
		);
		expect(stderr).not.toContain("API key has access");
	});
});
