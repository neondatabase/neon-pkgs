import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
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

	it("doesn't write a file whose content stays the same", async () => {
		const dir = mkdtempSync(join(cwd, "unchanged-"));
		const file = join(dir, ".env.local");
		writeFileSync(
			join(dir, "neon.ts"),
			"export default { branch: () => ({}) };",
		);
		writeFileSync(file, "# mine\nPORT=3000 # the web app\n\n");
		const run = async (...args: string[]) => {
			const { code, stderr } = await runCli(args, {
				cwd: dir,
				contextFile: join(dir, ".neon"),
				json: false,
			});
			expect(code, stderr).toBe(0);
			expect(stderr).toMatch(
				/Pulled \d+ Neon variables into \S*\.env\.local/,
			);
		};
		await run("link", "--project-id", projectId, "--branch", branchId);
		const content = readFileSync(file, "utf8");
		// Booleans, because a failed assertion prints its values, and these hold a password.
		expect(content.startsWith("# mine\nPORT=3000 # the web app\n")).toBe(
			true,
		);
		expect(/^DATABASE_URL=/m.test(content)).toBe(true);

		const lastYear = new Date("2025-01-01T00:00:00Z");
		utimesSync(file, lastYear, lastYear);
		for (const args of [
			["env", "pull"],
			["deploy"],
			["checkout", branchId],
			["link", "--branch", branchId],
		]) {
			await run(...args);
			expect(statSync(file).mtime, args.join(" ")).toEqual(lastYear);
		}

		writeFileSync(
			file,
			content.replace(/^DATABASE_URL=.*$/m, "DATABASE_URL=old"),
		);
		utimesSync(file, lastYear, lastYear);
		await run("deploy");
		expect(statSync(file).mtime).not.toEqual(lastYear);
		expect(readFileSync(file, "utf8") === content).toBe(true);
	});

	it("deploy keeps the variables of enabled services that neon.ts leaves out", async () => {
		const dir = mkdtempSync(join(cwd, "omitted-"));
		const file = join(dir, ".env.local");
		const run = async (...args: string[]) => {
			const { code, stderr } = await runCli(args, {
				cwd: dir,
				contextFile: join(dir, ".neon"),
				json: false,
			});
			expect(code, stderr).toBe(0);
			return stderr;
		};
		await run("link", "--project-id", projectId, "--branch", branchId);
		await run("neon-auth", "enable");
		await run("realtime", "enable");
		await run("env", "pull");
		const before = readEnvFile(file);
		expect(Object.keys(before)).toEqual(
			expect.arrayContaining([
				"NEON_AUTH_BASE_URL",
				"NEON_REALTIME_URL",
				"NEON_REALTIME_SECRET",
				"NEON_AI_GATEWAY_TOKEN",
			]),
		);
		writeFileSync(join(dir, "neon.ts"), "export default {};\n");

		const deployed = await run("deploy");

		expect(deployed).toMatch(/Pulled \d+ Neon variables into/);
		expect(deployed).not.toMatch(/Removed/);
		const after = readEnvFile(file);
		expect(Object.keys(after)).toEqual(Object.keys(before));
		// Names only, because a failed assertion prints its values.
		expect(
			Object.keys(before).filter((name) => after[name] !== before[name]),
		).toEqual([]);

		await run("realtime", "disable");
		const pulled = await run("env", "pull");
		expect(pulled).toMatch(
			/Removed\s+NEON_REALTIME_URL, NEON_REALTIME_SECRET/,
		);
		expect(readEnvFile(file).NEON_AUTH_BASE_URL).toBeDefined();
	});

	describe.sequential("the pull bundled into link and checkout", () => {
		const scratch = (): string => mkdtempSync(join(cwd, "bundled-"));
		const inDir = (dir: string) => ({
			cwd: dir,
			contextFile: join(dir, ".neon"),
			json: false,
		});
		const credentialsPath = () =>
			`/projects/${projectId}/branches/${branchId}/credentials`;
		const listCredentials = async () => {
			const { credentials } = await apiRequest<{
				credentials: { token_id: string }[];
			}>(credentialsPath());
			return credentials.map((c) => c.token_id).sort();
		};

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
				/Not pulled\s+Object Storage, to keep the AWS_\* variables already in \S*\.env\. Use `\S+ env pull -s object-storage` to replace them\./,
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

		it("repeated pulls, a second file, and a hook leave the branch's credentials as they are", async () => {
			const dir = scratch();
			const before = await listCredentials();
			writeFileSync(
				join(dir, "neon.ts"),
				`import { writeFileSync } from "node:fs";
				export default {
					buckets: { uploads: {} },
					experimental: { hooks: { deploy: { after({ env }) {
						writeFileSync("hook-key-id", env.storage?.accessKeyId ?? "none");
					} } } },
				};\n`,
			);

			for (const args of [
				["link", "--project-id", projectId, "--branch", branchId],
				["env", "pull"],
				["env", "pull", "--file", ".env.second"],
				["env", "pull", "-s", "object-storage"],
				["deploy"],
			]) {
				const { code, stderr } = await runCli(args, inDir(dir));
				expect(code, stderr).toBe(0);
				expect(stderr).not.toContain("new credential");
			}

			expect(await listCredentials()).toEqual(before);
			const keyId = readEnvFile(
				join(dir, ".env.local"),
			).AWS_ACCESS_KEY_ID;
			expect(before).toContain(keyId);
			expect(
				readEnvFile(join(dir, ".env.second")).AWS_ACCESS_KEY_ID,
			).toBe(keyId);
			expect(readFileSync(join(dir, "hook-key-id"), "utf8")).toBe(keyId);
		});

		it("refreshes the rotated storage secret on link, init, pull, checkout and deploy, including both hooks", async () => {
			const dir = scratch();
			const options = inDir(dir);
			const target = [
				"--project-id",
				projectId,
				"--branch",
				branchId,
				"-y",
			];
			writeFileSync(
				join(dir, "neon.ts"),
				`import { writeFileSync } from "node:fs";
				function after({ env, event }) {
					if (env.storage?.accessKeyId === process.env.EXPECTED_ID &&
						env.storage.secretAccessKey === process.env.EXPECTED_SECRET)
						writeFileSync(event.type, "ok");
				}
				export default {
					buckets: { uploads: {} },
					experimental: { hooks: { checkout: { after }, deploy: { after } } },
				};`,
			);
			const linked = await runCli(["link", ...target], options);
			expect(linked.code, linked.stderr).toBe(0);
			const file = join(dir, ".env.local");
			const before = await listCredentials();
			for (const args of [
				["link", ...target],
				["init", "--no-agent-setup", ...target],
				["env", "pull", "-s", "object-storage"],
				["checkout", branchId],
				["deploy", "--branch", branchId],
			]) {
				const previous = readEnvFile(file);
				const rotated = await apiRequest<{
					token_id: string;
					s3_secret_access_key: string;
				}>(
					`${credentialsPath()}/${previous.AWS_ACCESS_KEY_ID}/rotate`,
					{ method: "POST" },
				);
				expect(rotated.token_id === previous.AWS_ACCESS_KEY_ID).toBe(
					true,
				);
				expect(Boolean(rotated.s3_secret_access_key)).toBe(true);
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
				expect(await listCredentials()).toEqual(before);
				if (args[0] === "checkout" || args[0] === "deploy") {
					expect(
						existsSync(join(dir, `neon-${args[0]}`)),
						result.stderr,
					).toBe(true);
				}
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
				`import { appendFileSync } from "node:fs";
				export default {
					buckets: { uploads: {} },
					experimental: { hooks: { create: { after({ env }) {
						const storage = env.storage;
						appendFileSync("hook-key", storage?.secretAccessKey && storage.endpoint && storage.region
							? storage.accessKeyId : "missing");
					} } } },
				};`,
			);
			const checkout = await runCli(
				["checkout", "e2e-hook", "--create", "--no-env-pull"],
				options,
			);
			expect(checkout.code, checkout.stderr).toBe(0);
			expect(existsSync(join(dir, ".env.local"))).toBe(false);
			expect(existsSync(join(dir, ".env"))).toBe(false);
			const key = readFileSync(join(dir, "hook-key"), "utf8");
			expect(key).not.toBe("missing");
			const again = await runCli(["checkout", "e2e-hook"], options);
			expect(again.code, again.stderr).toBe(0);
			expect(again.stderr).not.toContain("new credential");
			expect(
				readEnvFile(join(dir, ".env.local")).AWS_ACCESS_KEY_ID === key,
			).toBe(true);
			expect(readFileSync(join(dir, "hook-key"), "utf8") === key).toBe(
				true,
			);
		});

		it("checkout moves the Object Storage and AI Gateway variables the file has to the new branch", async () => {
			const dir = scratch();
			const linked = await runCli(
				[
					"link",
					"--project-id",
					projectId,
					"--branch",
					branchId,
					"--no-env-pull",
				],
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
			expect(env.AWS_ENDPOINT_URL_S3, stderr).toMatch(
				new RegExp(`^https://${newBranch}\\.`),
			);
			expect(
				Boolean(
					env.AWS_ACCESS_KEY_ID &&
						env.AWS_SECRET_ACCESS_KEY &&
						env.AWS_REGION,
				),
			).toBe(true);
			// An inherited key can still work. Check the pair against the child's bucket.
			const s3 = new S3Client({
				endpoint: env.AWS_ENDPOINT_URL_S3,
				region: env.AWS_REGION,
				forcePathStyle: true,
				credentials: {
					accessKeyId: env.AWS_ACCESS_KEY_ID,
					secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
				},
			});
			try {
				await expect
					.poll(
						async () => {
							const list = await s3.send(
								new ListObjectsV2Command({ Bucket: "uploads" }),
							);
							return list.Name;
						},
						{ timeout: 30_000, interval: 500 },
					)
					.toBe("uploads");
			} finally {
				s3.destroy();
			}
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
