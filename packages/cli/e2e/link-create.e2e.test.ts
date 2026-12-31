import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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

type Branch = { id: string; name: string; expires_at?: string };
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
		expect(stderr.match(/Pulled \d+ Neon variables/g)).toHaveLength(1);
		expect(context()).toMatchObject({ orgId, branch: "dev" });
		const branches = await branchesOf(context().projectId);
		expect(branches.map(({ name }) => name).sort()).toEqual([
			"dev",
			"main",
		]);
		const dev = branches.find(({ name }) => name === "dev");
		expect(dev?.expires_at).toBeTruthy();
		expect(branchIn(cwd)).toBe(dev?.id);
	});

	it("creates a branch in an existing project, with one or several branches", async () => {
		for (const [name, args] of [
			["first", ["--project-id", projectId, "--branch", "first"]],
			[
				"second",
				["--params", JSON.stringify({ projectId, branch: "second" })],
			],
		] satisfies [string, string[]][]) {
			const { cwd, link, context } = folder();
			const { code, stderr } = await link(...args, "--create");
			expect(code, stderr).toBe(0);
			expect(context()).toEqual({ orgId, projectId, branch: name });
			const branch = (await branchesOf(projectId)).find(
				(one) => one.name === name,
			);
			expect(branchIn(cwd)).toBe(branch?.id);
		}
	});

	it("in a new folder, links nothing when the branch can't be created", async () => {
		const { cwd, link } = folder();
		const { code } = await link(
			"--project-id",
			projectId,
			"--branch",
			"x".repeat(300),
			"--create",
		);
		expect(code).toBe(1);
		expect(existsSync(join(cwd, ".neon"))).toBe(false);
	});

	it("in a linked folder, creates the branch in that project and keeps the pin when it can't", async () => {
		const { link, context } = folder();
		const linked = await link(
			"--project-id",
			projectId,
			"--branch",
			"main",
		);
		expect(linked.code, linked.stderr).toBe(0);
		const created = await link("--branch", "third", "--create");
		expect(created.code, created.stderr).toBe(0);
		expect(context().branch).toBe("third");

		const again = await link("--branch", "main", "--create");
		expect(again.code).toBe(0);
		expect(again.stderr).toContain("WARNING: Branch main");
		expect(context().branch).toBe("main");

		// Neon refuses a name this long.
		for (const args of [
			["--branch", "x".repeat(300)],
			["--branch", "fourth", "--org-id", "org-other-lab-12345678"],
			// These describe another project.
			[
				"--branch",
				"fourth",
				"--project-id",
				projectId,
				"--project-name",
				"new",
			],
		]) {
			expect((await link(...args, "--create")).code).toBe(1);
			expect(context().branch).toBe("main");
		}
	});

	it("names the command to continue with when only the project was created", async () => {
		const { cwd, link, context } = folder();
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
		expect(stderr).toContain(
			"was created and is linked, on its branch main.",
		);
		expect(stderr).toMatch(/then run `neon checkout x+ --create --/);
		expect(stderr).toContain(`--context-file ${join(cwd, ".neon")}`);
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
			[["--branch", "dev"], "neon link -y --branch dev --create"],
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
		expect(stderr).toContain(
			"--project-id <project-id> --branch dev --create",
		);
	});
});
