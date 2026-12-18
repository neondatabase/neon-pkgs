import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createProject, deleteProject } from "@neon/e2e-harness";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { detectApiKeyScope, e2eTest, uniqueProjectName } from "./helpers.js";

/** The published entry point (`bin.neon-env`). `test:e2e` builds it first. */
const CLI_ENTRY = resolve(import.meta.dirname, "..", "dist", "cli.js");
const CONFIG_SRC = resolve(import.meta.dirname, "../../config/src/v1.ts");

/** Never a real project: a NEON_PROJECT_ID that would 404 if neon-env used it. */
const MISSING_PROJECT_ID = "neon-ts-e2e-missing-000000";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function linkedDir(projectId: string | undefined): string {
	const dir = mkdtempSync(join(tmpdir(), "neon-env-order-"));
	dirs.push(dir);
	writeFileSync(
		join(dir, "neon.ts"),
		`import { defineConfig } from "${CONFIG_SRC}";\nexport default defineConfig({});\n`,
	);
	if (projectId) {
		writeFileSync(
			join(dir, ".neon"),
			JSON.stringify({ projectId, branch: "main" }),
		);
	}
	return dir;
}

function exportEnv(cwd: string, env: Record<string, string>, args: string[]) {
	const { NEON_BRANCH, NEON_BRANCH_ID, NEON_PROJECT_ID, ...inherited } =
		process.env;
	const result = spawnSync(
		process.execPath,
		[CLI_ENTRY, "export", "--format", "json", ...args],
		{ cwd, env: { ...inherited, ...env }, encoding: "utf-8" },
	);
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

describe("e2e — neon-env project order matches the neon CLI", () => {
	let projectId = "";
	let created = false;

	beforeAll(async () => {
		const scope = await detectApiKeyScope();
		if (scope.kind === "project") {
			projectId = scope.projectId;
			return;
		}
		projectId = await createProject({
			name: uniqueProjectName("env-order"),
		});
		created = true;
	});

	afterAll(async () => {
		if (created) await deleteProject(projectId);
	});

	e2eTest(
		".neon wins over a NEON_PROJECT_ID that names another project",
		async () => {
			const result = exportEnv(
				linkedDir(projectId),
				{ NEON_PROJECT_ID: MISSING_PROJECT_ID },
				[],
			);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout).DATABASE_URL).toMatch(
				/^postgresql:\/\//,
			);
			expect(result.stderr).toBe(
				`Using project ${projectId} from .neon. NEON_PROJECT_ID names ${MISSING_PROJECT_ID}; pass --project-id ${MISSING_PROJECT_ID} to use that project.\n`,
			);
		},
	);

	e2eTest("no notice when .neon and NEON_PROJECT_ID agree", async () => {
		const result = exportEnv(
			linkedDir(projectId),
			{ NEON_PROJECT_ID: projectId },
			[],
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
	});

	e2eTest(
		"a NEON_PROJECT_ID that names no project says where the ID came from",
		async () => {
			const result = exportEnv(
				linkedDir(undefined),
				{ NEON_PROJECT_ID: MISSING_PROJECT_ID },
				["--branch", "main"],
			);
			expect(result.status).toBe(8);
			expect(result.stderr).toContain(
				`The project ID ${MISSING_PROJECT_ID} came from NEON_PROJECT_ID. Unset it, or pass --project-id.`,
			);
		},
	);
});
