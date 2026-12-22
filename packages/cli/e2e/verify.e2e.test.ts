import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	runCliJson,
	spawnCli,
	uniqueProjectName,
	waitForProjectReady,
} from "./helpers.js";

const FLAG = { NEON_EXPERIMENTAL: "1" };

type Branch = { id: string; name: string };

describe.sequential("e2e — neon verify against the real API", () => {
	let projectId: string;
	let parent: Branch;
	let connectionString: string;
	let cwd: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-verify"),
		});
		const branches = await listBranches();
		[parent] = branches;
		const uri = await runCli(
			["connection-string", parent.id, "--project-id", projectId],
			{ json: false },
		);
		connectionString = uri.stdout.trim();
		await query(
			"CREATE TABLE tasks (id int PRIMARY KEY, status text NOT NULL)",
		);
		await query(
			"INSERT INTO tasks SELECT n, n::text FROM generate_series(1, 200000) n",
		);
		cwd = mkdtempSync(join(tmpdir(), "neon-verify-e2e-"));
	});

	afterAll(async () => {
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		if (projectId) await deleteProject(projectId);
	});

	const query = async (sql: string) => {
		const client = new pg.Client({ connectionString });
		await client.connect();
		try {
			return (await client.query(sql)).rows;
		} finally {
			await client.end();
		}
	};

	const listBranches = () =>
		runCliJson<Branch[]>(["branches", "list", "--project-id", projectId]);

	const migration = (name: string, sql: string) => {
		const dir = join(cwd, name);
		mkdirSync(dir);
		writeFileSync(join(dir, `${name}.sql`), sql);
		return [
			"verify",
			"--migration",
			"--migrations",
			name,
			"--project-id",
			projectId,
			"--branch",
			parent.id,
		];
	};

	/** The parent and every other branch are as they were. */
	const expectUntouched = async (before: Branch[]) => {
		expect((await listBranches()).map(({ id }) => id).sort()).toEqual(
			before.map(({ id }) => id).sort(),
		);
		expect(
			await query(
				"SELECT data_type FROM information_schema.columns WHERE table_name = 'tasks' ORDER BY ordinal_position",
			),
		).toEqual([{ data_type: "integer" }, { data_type: "text" }]);
	};

	it("passes a migration that blocks writes briefly", async () => {
		const before = await listBranches();
		const { code, stdout, stderr } = await runCli(
			migration("add_column", "ALTER TABLE tasks ADD COLUMN due date"),
			{ cwd, env: FLAG, json: false },
		);
		expect(stdout, stderr).toBe("add_column  ok\n");
		expect(code).toBe(0);
		await expectUntouched(before);
	});

	it("fails a migration that blocks writes longer than the limit, from a protected branch", async () => {
		const before = await listBranches();
		await protect(true);
		try {
			const { code, stdout } = await runCli(
				[
					...migration(
						"rewrite",
						"ALTER TABLE tasks ALTER COLUMN status TYPE int USING status::int",
					),
					"--max-blocked",
					"1ms",
				],
				{ cwd, env: FLAG },
			);
			expect(JSON.parse(stdout)).toMatchObject({
				status: "fail",
				checks: [
					{
						name: "rewrite",
						status: "fail",
						blocked: [
							{ table: "tasks", blocked_ms: expect.any(Number) },
						],
					},
				],
			});
			expect(code).toBe(1);
		} finally {
			await protect(false);
		}
		await expectUntouched(before);
	});

	it("deletes only the branch it created when interrupted", async () => {
		const before = await listBranches();
		const child = spawnCli(migration("slow", "SELECT pg_sleep(60)"), {
			cwd,
			env: FLAG,
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
			if (stderr.includes("Created branch") && !child.killed) {
				child.kill("SIGINT");
			}
		});
		const code = await new Promise((resolve) => child.on("close", resolve));
		expect(stderr).toMatch(
			/^Created branch (verify-\w+) .*\nDeleted branch \1\.\nERROR: Interrupted\.\n$/,
		);
		expect(code).toBe(130);
		await expectUntouched(before);
	});

	const protect = async (value: boolean) => {
		await apiRequest(`/projects/${projectId}/branches/${parent.id}`, {
			method: "PATCH",
			body: { branch: { protected: value } },
		});
		await waitForProjectReady(projectId);
	};
});
