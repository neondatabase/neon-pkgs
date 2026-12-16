import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
			expect(linked.stderr).toContain(
				"Reused an existing Object Storage key",
			);
			expect(linked.stderr).toContain(
				"No storage keys were rotated or revoked",
			);
			const env = readEnvFile(join(dir, ".env.local"));
			expect(new URL(env.AWS_ENDPOINT_URL_S3 ?? "").hostname).toMatch(
				new RegExp(`^${branchId}\\.`),
			);
			expect(env.AWS_ACCESS_KEY_ID).toBeDefined();
			const again = await runCli(
				["env", "pull", "-s", "object-storage"],
				inDir(dir),
			);
			expect(again.code, again.stderr).toBe(0);
			expect(again.stderr).toContain("Kept the local Object Storage key");
			const after = readEnvFile(join(dir, ".env.local"));
			expect(after.AWS_ACCESS_KEY_ID === env.AWS_ACCESS_KEY_ID).toBe(
				true,
			);
			expect(
				after.AWS_SECRET_ACCESS_KEY === env.AWS_SECRET_ACCESS_KEY,
			).toBe(true);
		});

		it("link and init refresh the storage default after rotation", async () => {
			const dir = scratch();
			const options = inDir(dir);
			writeFileSync(
				join(dir, "neon.ts"),
				"export default { buckets: { uploads: {} } };",
			);
			const target = [
				"--project-id",
				projectId,
				"--branch",
				branchId,
				"-y",
			];
			const linked = await runCli(["link", ...target], options);
			expect(linked.code, linked.stderr).toBe(0);
			const file = join(dir, ".env.local");
			const path = `/projects/${projectId}/branches/${branchId}/credentials`;
			const count = async () =>
				(await apiRequest<{ credentials: unknown[] }>(path)).credentials
					.length;
			const initial = await count();
			for (const command of [["link"], ["init", "--no-agent-setup"]]) {
				const previous = readEnvFile(file);
				const rotated = await apiRequest<{
					token_id: string;
					s3_secret_access_key: string;
				}>(`${path}/${previous.AWS_ACCESS_KEY_ID}/rotate`, {
					method: "POST",
				});
				const result = await runCli([...command, ...target], options);
				expect(result.code, result.stderr).toBe(0);
				const current = readEnvFile(file);
				expect(
					current.AWS_ACCESS_KEY_ID === previous.AWS_ACCESS_KEY_ID,
				).toBe(true);
				expect(current.AWS_ACCESS_KEY_ID === rotated.token_id).toBe(
					true,
				);
				expect(
					current.AWS_SECRET_ACCESS_KEY !==
						previous.AWS_SECRET_ACCESS_KEY,
				).toBe(true);
				expect(
					current.AWS_SECRET_ACCESS_KEY ===
						rotated.s3_secret_access_key,
				).toBe(true);
				expect(await count()).toBe(initial);
			}
		});

		it("runs create.after once with storage when checkout skips the env file", async () => {
			const dir = scratch();
			const options = inDir(dir);
			const linked = await runCli(
				[
					"link",
					"--project-id",
					projectId,
					"--branch",
					branchId,
					"--no-env-pull",
				],
				options,
			);
			expect(linked.code, linked.stderr).toBe(0);
			writeFileSync(
				join(dir, "neon.ts"),
				`
				import { appendFileSync } from "node:fs";
				export default {
					buckets: { uploads: {} },
					experimental: { hooks: { create: { after({ env }) {
						if (env.storage?.accessKeyId && env.storage.secretAccessKey &&
							env.storage.endpoint && env.storage.region)
							appendFileSync("hook-status", "ready");
					} } } }
				};
			`,
			);
			const checkout = await runCli(
				["checkout", "e2e-hook", "--create", "--no-env-pull"],
				options,
			);
			expect(checkout.code, checkout.stderr).toBe(0);
			expect(existsSync(join(dir, ".env.local"))).toBe(false);
			expect(existsSync(join(dir, ".env"))).toBe(false);
			expect(readFileSync(join(dir, "hook-status"), "utf8")).toBe(
				"ready",
			);
			const again = await runCli(["checkout", "e2e-hook"], options);
			expect(again.code, again.stderr).toBe(0);
			expect(again.stderr).toContain(
				"Reused an existing Object Storage key",
			);
			expect(readFileSync(join(dir, "hook-status"), "utf8")).toBe(
				"ready",
			);
		});

		it("pull, checkout and deploy write the rotated secret and pass it to both hooks", async () => {
			const dir = scratch();
			const options = inDir(dir);
			const linked = await runCli(
				[
					"link",
					"--project-id",
					projectId,
					"--branch",
					branchId,
					"--no-env-pull",
				],
				options,
			);
			expect(linked.code, linked.stderr).toBe(0);
			const pulled = await runCli(
				["env", "pull", "-s", "object-storage", "--create-storage-key"],
				options,
			);
			expect(pulled.code, pulled.stderr).toBe(0);
			const file = join(dir, ".env.local");
			const local = readEnvFile(file);
			const path = `/projects/${projectId}/branches/${branchId}/credentials`;
			const keyCount = async () =>
				(await apiRequest<{ credentials: unknown[] }>(path)).credentials
					.length;
			const initialCount = await keyCount();
			writeFileSync(
				join(dir, "neon.ts"),
				`
				import { writeFileSync } from "node:fs";
				function after({ env, event }) {
					if (env.storage?.accessKeyId === process.env.EXPECTED_ID &&
						env.storage.secretAccessKey === process.env.EXPECTED_SECRET) {
						writeFileSync(event.type, "ok");
					}
				}
				export default {
					buckets: { uploads: {} },
					experimental: { hooks: { checkout: { after }, deploy: { after } } },
				};
			`,
			);
			for (const args of [
				["env", "pull", "-s", "object-storage"],
				["checkout", branchId],
				["deploy", "--branch", branchId],
			]) {
				const previous = readEnvFile(file);
				const rotated = await apiRequest<{
					token_id: string;
					s3_secret_access_key: string;
				}>(`${path}/${local.AWS_ACCESS_KEY_ID}/rotate`, {
					method: "POST",
				});
				expect(rotated.token_id === local.AWS_ACCESS_KEY_ID).toBe(true);
				expect(
					rotated.s3_secret_access_key !==
						previous.AWS_SECRET_ACCESS_KEY,
				).toBe(true);
				const result = await runCli(args, {
					...options,
					env: {
						EXPECTED_ID: rotated.token_id,
						EXPECTED_SECRET: rotated.s3_secret_access_key,
					},
				});
				expect(result.code, result.stderr).toBe(0);
				const current = readEnvFile(file);
				expect(current.AWS_ACCESS_KEY_ID === rotated.token_id).toBe(
					true,
				);
				expect(
					current.AWS_SECRET_ACCESS_KEY ===
						rotated.s3_secret_access_key,
				).toBe(true);
				expect(await keyCount()).toBe(initialCount);
				if (args[0] === "env") continue;
				expect(
					existsSync(join(dir, `neon-${args[0]}`)),
					result.stderr,
				).toBe(true);
			}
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
			const parent = readEnvFile(join(dir, ".env.local"));
			expect(
				Boolean(
					parent.AWS_ACCESS_KEY_ID && parent.AWS_SECRET_ACCESS_KEY,
				),
			).toBe(true);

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
			expect(
				Boolean(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY),
			).toBe(true);
			expect(env.AWS_ACCESS_KEY_ID !== parent.AWS_ACCESS_KEY_ID).toBe(
				true,
			);
			expect(
				env.AWS_SECRET_ACCESS_KEY !== parent.AWS_SECRET_ACCESS_KEY,
			).toBe(true);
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

	describe.sequential("envFiles in a monorepo's neon.ts", () => {
		const monorepo = (envFiles: string): string => {
			const dir = mkdtempSync(join(cwd, "monorepo-"));
			for (const app of ["apps/web", "apps/api", "packages/database"]) {
				mkdirSync(join(dir, app), { recursive: true });
			}
			writeFileSync(
				join(dir, "neon.ts"),
				`export default { envFiles: ${envFiles} };\n`,
			);
			return dir;
		};
		const at = (root: string, dir = root) => ({
			cwd: dir,
			contextFile: join(root, ".neon"),
			json: false,
		});

		it("link, env pull from an app directory, and --file", async () => {
			const root = monorepo(
				'["apps/web/.env.local", "apps/api/.env.local"]',
			);
			writeFileSync(join(root, "apps/web/.env.local"), "APP_NAME=web\n");

			const linked = await runCli(
				["link", "--project-id", projectId, "--branch", branchId],
				at(root),
			);

			expect(linked.code, linked.stderr).toBe(0);
			expect(linked.stderr).toMatch(
				/Pulled \d+ Neon variables into 2 files\n\s+Files\s+apps\/web\/\.env\.local\n\s+apps\/api\/\.env\.local/,
			);
			const web = readEnvFile(join(root, "apps/web/.env.local"));
			const api = readEnvFile(join(root, "apps/api/.env.local"));
			expect(web).toEqual({ APP_NAME: "web", ...api });
			expect(api.NEON_BRANCH_ID).toBe(branchId);
			expect(existsSync(join(root, ".env.local"))).toBe(false);

			const pulled = await runCli(
				["env", "pull"],
				at(root, join(root, "apps/web")),
			);
			expect(pulled.code, pulled.stderr).toBe(0);
			expect(pulled.stderr).toMatch(/into 2 files/);
			expect(existsSync(join(root, "apps/web/apps"))).toBe(false);
			expect(readEnvFile(join(root, "apps/api/.env.local"))).toEqual(api);

			const single = await runCli(
				["env", "pull", "--file", ".env.only"],
				at(root),
			);
			expect(single.code, single.stderr).toBe(0);
			expect(single.stderr).toMatch(/into \.env\.only/);
			expect(readEnvFile(join(root, ".env.only")).DATABASE_URL).toBe(
				api.DATABASE_URL,
			);
		});

		it("checkout writes the files the function returns for each branch", async () => {
			const root = monorepo(
				'(branch) => branch.isDefault ? ["apps/web/.env.local"] : ["apps/web/.env.local", "packages/database/.env"]',
			);
			const linked = await runCli(
				["link", "--project-id", projectId, "--branch", branchId],
				at(root),
			);
			expect(linked.code, linked.stderr).toBe(0);
			expect(existsSync(join(root, "packages/database/.env"))).toBe(
				false,
			);

			const created = await runCli(
				["checkout", "e2e-env-files", "--create"],
				at(root),
			);

			expect(created.code, created.stderr).toBe(0);
			const web = readEnvFile(join(root, "apps/web/.env.local"));
			const preview = web.NEON_BRANCH_ID;
			expect(preview, created.stderr).toMatch(/^br-/);
			expect(preview).not.toBe(branchId);
			expect(readEnvFile(join(root, "packages/database/.env"))).toEqual(
				web,
			);

			const back = await runCli(["checkout", branchId], at(root));

			expect(back.code, back.stderr).toBe(0);
			expect(back.stderr).toMatch(/into apps\/web\/\.env\.local/);
			expect(
				readEnvFile(join(root, "apps/web/.env.local")).NEON_BRANCH_ID,
			).toBe(branchId);
			// Left out of the default branch's list, so it keeps the preview pull.
			expect(
				readEnvFile(join(root, "packages/database/.env"))
					.NEON_BRANCH_ID,
			).toBe(preview);
		});

		it("link warns and writes nothing when an entry's directory is missing", async () => {
			const root = monorepo('["apps/web/.env.local", "apps/docs/.env"]');

			const linked = await runCli(
				["link", "--project-id", projectId, "--branch", branchId],
				at(root),
			);

			expect(linked.code, linked.stderr).toBe(0);
			expect(linked.stderr).toMatch(
				/Branch pinned, but pulling its Neon env vars failed: Cannot write envFiles entry "apps\/docs\/\.env" in \S*neon\.ts: directory \S*apps\/docs does not exist/,
			);
			expect(existsSync(join(root, "apps/web/.env.local"))).toBe(false);

			const pulled = await runCli(["env", "pull"], at(root));
			expect(pulled.code).not.toBe(0);
			expect(pulled.stderr).toMatch(
				/Cannot write envFiles entry "apps\/docs\/\.env"/,
			);
		});
	});
});
