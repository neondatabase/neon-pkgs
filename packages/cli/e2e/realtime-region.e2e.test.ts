import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	uniqueProjectName,
} from "./helpers.js";

/** A region without Realtime. Pick another one when Realtime arrives there. */
const REGION = "aws-sa-east-1";

it("names the project's region when Realtime isn't available", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "neon-realtime-region-e2e-"));
	const projectId = await createProject({
		name: uniqueProjectName("cli-realtime-region"),
		region: REGION,
	});
	try {
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { preview: { realtime: true } };",
		);
		for (const args of [["deploy"], ["env", "pull"]]) {
			const { code, stderr } = await runCli(
				[...args, "--project-id", projectId, "--branch", "main"],
				{ cwd, contextFile: join(cwd, ".neon"), json: false },
			);
			expect(code).toBe(1);
			expect(stderr).toContain(
				`Realtime isn't available for project '${projectId}', which is in ${REGION}.`,
			);
		}
	} finally {
		await deleteProject(projectId);
		rmSync(cwd, { recursive: true });
	}
});
