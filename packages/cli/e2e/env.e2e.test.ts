import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEnvFile } from "../src/env_file.js";
import {
	createProject,
	deleteProject,
	runCli,
	uniqueProjectName,
	waitForProjectReady,
} from "./helpers.js";

/** A branch created from one with buckets can list none for a moment after it is created. */
const waitForBucket = async (
	projectId: string,
	branchName: string,
	bucket: string,
): Promise<void> => {
	const { branches } = await apiRequest<{
		branches: { id: string; name: string }[];
	}>(`/projects/${projectId}/branches`);
	const branchId = branches.find((b) => b.name === branchName)?.id;
	if (!branchId) throw new Error(`project has no branch ${branchName}`);
	for (let attempt = 0; attempt < 20; attempt++) {
		const { buckets } = await apiRequest<{ buckets: { name: string }[] }>(
			`/projects/${projectId}/branches/${branchId}/buckets`,
		);
		if (buckets.some((b) => b.name === bucket)) return;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`branch ${branchName} never listed bucket ${bucket}`);
};

describe.sequential("e2e — neon env pull against the real API", () => {
	let projectId: string;
	let branchId: string;
	let cwd: string;

	beforeAll(async () => {
		cwd = mkdtempSync(join(tmpdir(), "neon-env-pull-e2e-"));
		projectId = await createProject({
			name: uniqueProjectName("cli-env"),
		});
		const { branches } = await apiRequest<{
			branches: { id: string; default?: boolean }[];
		}>(`/projects/${projectId}/branches`);
		const branch = branches.find((candidate) => candidate.default);
		if (!branch) throw new Error("project has no default branch");
		branchId = branch.id;
	});

	afterAll(async () => {
		if (projectId) await deleteProject(projectId);
		if (cwd) rmSync(cwd, { recursive: true, force: true });
	});

	it("writes only the env variable selected with -e", async () => {
		const result = await runCli(
			[
				"env",
				"pull",
				"--project-id",
				projectId,
				"--branch",
				branchId,
				"--file",
				".env.selected",
				"-e",
				"DATABASE_URL",
			],
			{ cwd, json: false },
		);

		expect(result.code, result.stderr).toBe(0);
		const env = readEnvFile(join(cwd, ".env.selected"));
		expect(env).toEqual({
			DATABASE_URL: expect.stringMatching(/^postgresql:\/\//),
		});
	});

	it("connects DATABASE_URL as the role named with --role-name", async () => {
		await apiRequest(`/projects/${projectId}/branches/${branchId}/roles`, {
			method: "POST",
			body: { role: { name: "cli_e2e_app" } },
		});
		await waitForProjectReady(projectId);

		const result = await runCli(
			[
				"env",
				"pull",
				"--project-id",
				projectId,
				"--branch",
				branchId,
				"--file",
				".env.role",
				"-e",
				"DATABASE_URL",
				"--role-name",
				"cli_e2e_app",
			],
			{ cwd, json: false },
		);

		expect(result.code, result.stderr).toBe(0);
		const env = readEnvFile(join(cwd, ".env.role"));
		expect(new URL(env.DATABASE_URL).username).toBe("cli_e2e_app");
	});

	describe.sequential("the pull bundled into link and checkout", () => {
		const scratch = (): string => mkdtempSync(join(cwd, "bundled-"));
		const inDir = (dir: string) => ({
			cwd: dir,
			contextFile: join(dir, ".neon"),
			json: false,
		});

		beforeAll(async () => {
			const created = await runCli(
				[
					"buckets",
					"create",
					"uploads",
					"--project-id",
					projectId,
					"--branch",
					branchId,
				],
				{ json: false },
			);
			expect(created.code, created.stderr).toBe(0);
		});

		it("leaves a user's own AWS_* alone and says so", async () => {
			const dir = scratch();
			const own = [
				"AWS_ACCESS_KEY_ID=AKIAOWNKEY",
				"AWS_SECRET_ACCESS_KEY=own-secret",
				"AWS_ENDPOINT_URL_S3=https://acct.r2.cloudflarestorage.com",
			];
			writeFileSync(join(dir, ".env"), `${own.join("\n")}\n`);

			const linked = await runCli(
				["link", "--project-id", projectId],
				inDir(dir),
			);

			expect(linked.code, linked.stderr).toBe(0);
			const env = readFileSync(join(dir, ".env"), "utf8");
			for (const line of own) expect(env).toContain(`${line}\n`);
			expect(env).toMatch(/^DATABASE_URL=/m);
			expect(linked.stderr).toMatch(
				/Not pulled\s+Object Storage, to keep the AWS_\* keys already in \S*\.env\. Use `\S+ env pull -s object-storage` to replace them\./,
			);
		});

		it("link into a fresh directory still writes Object Storage", async () => {
			const dir = scratch();

			const linked = await runCli(
				["link", "--project-id", projectId],
				inDir(dir),
			);

			expect(linked.code, linked.stderr).toBe(0);
			expect(linked.stderr).not.toMatch(/Not pulled/);
			const env = readEnvFile(join(dir, ".env.local"));
			expect(new URL(env.AWS_ENDPOINT_URL_S3 ?? "").hostname).toMatch(
				new RegExp(`^${branchId}\\.`),
			);
			expect(env.AWS_ACCESS_KEY_ID).toBeDefined();
		});

		it("checkout moves the Object Storage and AI Gateway variables the file has to the new branch", async () => {
			const dir = scratch();
			const linked = await runCli(
				["link", "--project-id", projectId, "--no-env-pull"],
				inDir(dir),
			);
			expect(linked.code, linked.stderr).toBe(0);
			const pulled = await runCli(["env", "pull"], inDir(dir));
			expect(pulled.code, pulled.stderr).toBe(0);

			const checkedOut = await runCli(
				["checkout", "e2e-bundled", "--create"],
				inDir(dir),
			);

			const stderr = checkedOut.stderr;
			expect(checkedOut.code, stderr).toBe(0);
			expect(stderr).not.toMatch(/Removed|Not pulled/);
			const env = readEnvFile(join(dir, ".env.local"));
			const newBranch = env.NEON_BRANCH_ID;
			expect(newBranch, stderr).toMatch(/^br-/);
			expect(newBranch, stderr).not.toBe(branchId);
			expect(env.AWS_ENDPOINT_URL_S3, stderr).toMatch(
				new RegExp(`^https://${newBranch}\\.`),
			);
			expect(env.NEON_AI_GATEWAY_BASE_URL, stderr).toMatch(
				new RegExp(`^https://${newBranch}-`),
			);
			expect(env.NEON_AI_GATEWAY_TOKEN, stderr).toBeDefined();
		});

		it("env pull removes another branch's Object Storage credentials when the branch has no buckets", async () => {
			const dir = scratch();
			const linked = await runCli(
				["link", "--project-id", projectId, "--branch", branchId],
				inDir(dir),
			);
			expect(linked.code, linked.stderr).toBe(0);
			const created = await runCli(
				[
					"branches",
					"create",
					"--project-id",
					projectId,
					"--name",
					"e2e-no-buckets",
				],
				{ json: false },
			);
			expect(created.code, created.stderr).toBe(0);
			await waitForProjectReady(projectId);
			await waitForBucket(projectId, "e2e-no-buckets", "uploads");
			const deleted = await runCli(
				[
					"buckets",
					"delete",
					"uploads",
					"--project-id",
					projectId,
					"--branch",
					"e2e-no-buckets",
				],
				{ json: false },
			);
			expect(deleted.code, deleted.stderr).toBe(0);

			const pulled = await runCli(
				["env", "pull", "--branch", "e2e-no-buckets"],
				inDir(dir),
			);

			expect(pulled.code, pulled.stderr).toBe(0);
			const env = readEnvFile(join(dir, ".env.local"));
			expect("AWS_ACCESS_KEY_ID" in env, pulled.stderr).toBe(false);
			expect("AWS_SECRET_ACCESS_KEY" in env, pulled.stderr).toBe(false);
			expect("AWS_ENDPOINT_URL_S3" in env, pulled.stderr).toBe(false);
			expect(env.AWS_REGION, pulled.stderr).toBeDefined();
			expect(pulled.stderr).toMatch(
				new RegExp(
					`WARNING: Removed AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3 from \\S+: they are Object Storage credentials for branch ${branchId}, and the bucket list for br-\\S+ came back empty\\. Run \`\\S+ env pull --project-id ${projectId} --branch br-\\S+\` if br-\\S+ should have buckets\\.`,
				),
			);
		});
	});
});
