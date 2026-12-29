import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiRequest } from "@neon/e2e-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createProject,
	deleteProject,
	runCli,
	runCliJson,
	uniqueProjectName,
} from "./helpers.js";

type Branch = { id: string; name: string; default: boolean };
type Context = { orgId: string; projectId: string; branch: string };

describe.sequential("e2e: neon link --branch <name> --create", () => {
	const projects: string[] = [];
	const folders: string[] = [];
	let projectId: string;
	let orgId: string;

	beforeAll(async () => {
		projectId = await createProject({
			name: uniqueProjectName("cli-link-create"),
		});
		projects.push(projectId);
		const { project } = await apiRequest<{ project: { org_id: string } }>(
			`/projects/${projectId}`,
		);
		orgId = project.org_id;
	});

	afterAll(async () => {
		for (const folder of folders) rmSync(folder, { recursive: true });
		for (const id of projects) await deleteProject(id);
	});

	const folder = () => {
		const cwd = mkdtempSync(join(tmpdir(), "neon-link-create-e2e-"));
		folders.push(cwd);
		const contextFile = join(cwd, ".neon");
		return {
			cwd,
			link: (...args: string[]) =>
				runCli(["link", ...args], { cwd, contextFile, json: false }),
			context: (): Context =>
				JSON.parse(readFileSync(contextFile, "utf8")),
		};
	};
	const branchesOf = (id: string) =>
		runCliJson<Branch[]>(["branches", "list", "--project-id", id]);
	const branchIn = (cwd: string) =>
		/^NEON_BRANCH_ID="?([\w-]+)/m.exec(
			readFileSync(join(cwd, ".env.local"), "utf8"),
		)?.[1];

	it("creates a project and leaves a new branch checked out", async () => {
		const { cwd, link, context } = folder();
		writeFileSync(
			join(cwd, "neon.ts"),
			"export default { buckets: { files: {} }, branch: (branch) => (branch.exists ? {} : { ttl: '1h' }) };",
		);
		const { code, stdout, stderr } = await link(
			"--org-id",
			orgId,
			"--project-name",
			uniqueProjectName("cli-link-create-new"),
			"--region-id",
			"aws-us-east-2",
			"--branch",
			"dev",
			"--create",
		);
		projects.push(context().projectId);
		expect(code, stderr).toBe(0);
		expect(stdout).toContain("Created project");
		expect(stderr).toContain("Created branch dev");
		expect(context()).toMatchObject({ orgId, branch: "dev" });
		const branches = await branchesOf(context().projectId);
		expect(branches.map(({ name }) => name).sort()).toEqual([
			"dev",
			"main",
		]);
		expect(branchIn(cwd)).toBe(
			branches.find(({ name }) => name === "dev")?.id,
		);
	});

	it("creates a branch in an existing project, with one or several branches", async () => {
		for (const name of ["first", "second"]) {
			const { cwd, link, context } = folder();
			const { code, stderr } = await link(
				"--project-id",
				projectId,
				"--branch",
				name,
				"--create",
			);
			expect(code, stderr).toBe(0);
			expect(context()).toEqual({ orgId, projectId, branch: name });
			const branch = (await branchesOf(projectId)).find(
				(one) => one.name === name,
			);
			expect(branchIn(cwd)).toBe(branch?.id);
		}
	});

	it("in a linked folder, creates the branch in that project and keeps the pin when it can't", async () => {
		const { link, context } = folder();
		await link("--project-id", projectId, "--branch", "first");
		expect((await link("--branch", "third", "--create")).code).toBe(0);
		expect(context().branch).toBe("third");

		const again = await link("--branch", "first", "--create");
		expect(again.code).toBe(0);
		expect(again.stderr).toContain("WARNING: Branch first");
		expect(context().branch).toBe("first");

		// Neon refuses a name this long.
		const refused = await link("--branch", "x".repeat(300), "--create");
		expect(refused.code).toBe(1);
		expect(context().branch).toBe("first");
	});

	it("names the command to continue with when only the project was created", async () => {
		const { link, context } = folder();
		const { code, stderr } = await link(
			"--org-id",
			orgId,
			"--project-name",
			uniqueProjectName("cli-link-create-half"),
			"--region-id",
			"aws-us-east-2",
			"--branch",
			"x".repeat(300),
			"--create",
		);
		projects.push(context().projectId);
		expect(code).toBe(1);
		expect(stderr).toMatch(
			/was created and is linked, on its branch main\. Continue with `neon checkout x+ --create`/,
		);
		expect(context().branch).toBe("main");
	});

	it("refuses what it can't create before it links", async () => {
		const { cwd, link } = folder();
		for (const [args, message] of [
			[
				["--project-id", projectId],
				"--create needs the name of the branch",
			],
			[
				["--project-id", projectId, "--branch", "br-cool-lab-a1b2c3d4"],
				"--create needs a name for the new branch",
			],
			[
				[
					"--no-checks",
					"--org-id",
					orgId,
					"--project-id",
					projectId,
					"--branch",
					"dev",
				],
				"--create can't be used with --no-checks",
			],
			[
				["--clear", "--branch", "dev"],
				"--create can't be used with --clear",
			],
			[
				["--org-id", orgId, "--branch", "dev"],
				`neon link -y --org-id ${orgId}`,
			],
		] satisfies [string[], string][]) {
			const { code, stderr } = await link(...args, "--create");
			expect(code).toBe(1);
			expect(stderr).toContain(message);
			expect(() => readFileSync(join(cwd, ".neon"))).toThrow();
		}
		const { stderr } = await link(
			"--org-id",
			orgId,
			"--branch",
			"dev",
			"--create",
		);
		expect(stderr).toContain("--branch dev --create");
	});
});
