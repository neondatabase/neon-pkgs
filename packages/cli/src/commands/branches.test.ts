import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "vitest";
import YAML from "yaml";

import {
	forwardedPsqlArgs,
	NUMERIC_PSQL_ARGS,
	test,
} from "../test_utils/fixtures";

describe("branches", () => {
	/* list */

	test("list/yaml", async ({ testCliCommand }) => {
		await testCliCommand(["branches", "list", "--project-id", "test"]);
	});

	test("list/table output", async ({ testCliCommand }) => {
		await testCliCommand(["branches", "list", "--project-id", "test"], {
			outputTable: true,
		});
	});

	test("list/table marks the branch pinned in .neon as [current]", async ({
		testCliCommand,
	}) => {
		// Seed a .neon pinning the default branch; it should render `[default] [current] main`.
		const dir = mkdtempSync(join(tmpdir(), "neonctl-branches-"));
		const ctx = join(dir, ".neon");
		writeFileSync(
			ctx,
			JSON.stringify({
				projectId: "test",
				branchId: "br-main-branch-123456",
			}),
		);
		try {
			await testCliCommand(
				[
					"branches",
					"list",
					"--project-id",
					"test",
					"--context-file",
					ctx,
				],
				{ outputTable: true },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("list/table does not mark [current] when .neon links another project", async ({
		testCliCommand,
	}) => {
		const dir = mkdtempSync(join(tmpdir(), "neonctl-branches-"));
		const ctx = join(dir, ".neon");
		writeFileSync(
			ctx,
			JSON.stringify({ projectId: "other-project", branch: "main" }),
		);
		try {
			const { stdout } = await testCliCommand(
				[
					"branches",
					"list",
					"--project-id",
					"test",
					"--context-file",
					ctx,
				],
				{ outputTable: true, snapshot: false },
			);
			expect(stdout).not.toContain("[current]");
			expect(stdout).toContain("[default] main");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("get/table shows the branch detail view", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["branches", "get", "test_branch", "--project-id", "test"],
			{ outputTable: true },
		);
	});

	/* create */

	test("create/table titles each section for people", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			[
				"branches",
				"create",
				"--project-id",
				"test",
				"--name",
				"test_branch",
			],
			{ outputTable: true },
		);
		expect(stdout).toMatch(/^Branch\n/);
		expect(stdout).toContain("\nCompute\n");
		expect(stdout).toContain("\nConnection string\n");
	});

	test("create by default with r/w endpoint", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
		]);
	});

	for (const output of ["table", "json", "yaml"] as const) {
		test(`create --no-secrets/${output}`, async ({ testCliCommand }) => {
			const { stdout } = await testCliCommand(
				[
					"branches",
					"create",
					"--project-id",
					"test",
					"--name",
					"test_branch_no_secrets",
					"--no-secrets",
				],
				{ output, snapshot: false },
			);

			expect(stdout).not.toContain("never-expose-this-password");
			expect(stdout).not.toContain("connection_uri");
			expect(stdout).not.toContain("connection_parameters");

			if (output === "table") {
				expect(stdout).toContain("br-safe-output");
				return;
			}

			const parsed: unknown =
				output === "json" ? JSON.parse(stdout) : YAML.parse(stdout);
			expect(parsed).toEqual(
				expect.objectContaining({
					branch: expect.objectContaining({
						id: "br-safe-output",
					}),
				}),
			);
			expect(parsed).not.toHaveProperty("connection_uris");
		});
	}

	for (const output of ["json", "yaml"] as const) {
		test(`create --no-compute --no-secrets/${output}`, async ({
			testCliCommand,
		}) => {
			const { stdout } = await testCliCommand(
				[
					"branches",
					"create",
					"--project-id",
					"test",
					"--name",
					"test_branch_no_secrets_no_compute",
					"--no-compute",
					"--no-secrets",
				],
				{ output, snapshot: false },
			);

			const parsed: unknown =
				output === "json" ? JSON.parse(stdout) : YAML.parse(stdout);
			expect(parsed).toEqual(
				expect.objectContaining({
					branch: expect.objectContaining({
						id: "br-safe-no-compute",
					}),
				}),
			);
			expect(parsed).not.toHaveProperty("connection_uris");
			expect(parsed).not.toHaveProperty("endpoints");
		});
	}

	test("create branch and connect with psql", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
			"--psql",
		]);
	});

	test("create branch and connect with psql and psql args", async ({
		testCliCommand,
	}) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
			"--psql",
			"--",
			"-c",
			"SELECT 1",
		]);
	});

	test("create branch with psql forwards numeric-looking args as typed", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			[
				"branches",
				"create",
				"--project-id",
				"test",
				"--name",
				"test_branch",
				"--psql",
				"--",
				...NUMERIC_PSQL_ARGS,
			],
			{ snapshot: false },
		);
		expect(forwardedPsqlArgs(stdout)).toEqual(NUMERIC_PSQL_ARGS);
	});

	test("create with readonly endpoint", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
			"--type",
			"read_only",
		]);
	});

	test("create without endpoint", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
			"--no-compute",
		]);
	});

	test("create protected branch", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"protected_branch",
			"--protected",
		]);
	});

	test("create with parent by name", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch_with_parent_name",
			"--parent",
			"main",
		]);
	});

	test("create with parent by lsn", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch_with_parent_lsn",
			"--parent",
			"0/123ABC",
		]);
	});

	test("create with parent by timestamp", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch_with_parent_timestamp",
			"--parent",
			"2021-01-01T00:00:00.000Z",
		]);
	});

	test("create with suspend timeout", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch_with_suspend_timeout",
			"--suspend-timeout",
			"60",
		]);
	});

	test("create with fixed size CU", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch_with_fixed_cu",
			"--cu",
			"2",
		]);
	});

	test("create with autoscaled CU", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch_with_autoscaling",
			"--cu",
			"0.5-2",
		]);
	});

	test("create schema-only branch", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
			"--schema-only",
		]);
	});

	test("create schema-only branch fails without compute", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"create",
				"--project-id",
				"test",
				"--name",
				"test_branch",
				"--schema-only",
				"--no-compute",
			],
			{
				mockDir: "main",
				code: 1,
				stderr: "ERROR: Schema-only branches require a compute endpoint",
			},
		);
	});

	test("create schema-only branch fails with read-only compute", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"create",
				"--project-id",
				"test",
				"--name",
				"test_branch",
				"--schema-only",
				"--type",
				"read_only",
			],
			{
				mockDir: "main",
				code: 1,
				stderr: "ERROR: Schema-only branches require a read-write compute endpoint",
			},
		);
	});

	test("create schema-only branch at the root branch limit explains how to make room", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["branches", "create", "--project-id", "test", "--schema-only"],
			{
				mockDir: "root-branch-limit",
				env: { NEON_PROJECT_ID: "another-project" },
				code: 1,
				stderr: `ERROR: This project has reached its plan's limit on root branches, which have no parent. Schema-only branches and restored snapshots count toward it.
To make room, delete a root branch nobody needs (confirm with its owner first), or upgrade the plan. The default branch, protected branches, and branches with children can't be deleted.
  List branches (root branches have no parent_id): neon branches list --project-id test --output json
  Delete one: neon branches delete <branch-id> --project-id test
A normal branch (created without --schema-only) doesn't count toward the limit, but it copies the parent's data.
Limits per plan: https://neon.com/docs/guides/branching-schema-only`,
			},
		);
	});

	test("create with expiration date", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"create",
			"--project-id",
			"test",
			"--name",
			"test_branch",
			"--expiration-date",
			"2021-01-01T00:00:00.000Z",
		]);
	});

	/* delete */

	test("delete by id", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"delete",
			"br-sunny-branch-123456",
			"--project-id",
			"test",
		]);
	});

	/* rename */

	test("rename", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"rename",
			"test_branch",
			"new_test_branch",
			"--project-id",
			"test",
		]);
	});

	/* set default */
	test("set default by id", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"set-default",
			"br-sunny-branch-123456",
			"--project-id",
			"test",
		]);
	});

	/* get */

	test("get by id", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"get",
			"br-sunny-branch-123456",
			"--project-id",
			"test",
		]);
	});

	test("get by id", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"get",
			"br-cloudy-branch-12345678",
			"--project-id",
			"test",
		]);
	});

	test("get by name", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"get",
			"test_branch",
			"--project-id",
			"test",
		]);
	});

	test("get by name with numeric name", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"get",
			"123",
			"--project-id",
			"test",
		]);
	});

	/* add compute */

	test("add compute", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"add-compute",
			"test_branch",
			"--project-id",
			"test",
		]);
	});

	test("add compute with fixed size CU", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"add-compute",
			"test_branch_with_fixed_cu",
			"--project-id",
			"test",
			"--cu",
			"2",
		]);
	});

	test("add compute with autoscaled CU", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"add-compute",
			"test_branch_with_autoscaling",
			"--project-id",
			"test",
			"--cu",
			"0.5-2",
		]);
	});

	test("add compute with a name", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"add-compute",
			"test_branch_with_autoscaling",
			"--project-id",
			"test",
			"--cu",
			"0.5-2",
			"--name",
			"My fancy new compute",
		]);
	});

	/* reset */

	test("reset branch to parent", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"reset",
			"test_branch",
			"--project-id",
			"test",
			"--parent",
		]);
	});

	/* restore */

	test("restore branch to lsn", async ({ testCliCommand }) => {
		await testCliCommand(
			[
				"branches",
				"restore",
				"br-self-tolsn-123456",
				"^self@0/123ABC",
				"--project-id",
				"test",
				"--preserve-under-name",
				"backup",
			],
			{
				mockDir: "restore",
			},
		);
	});

	test("restore to parent branch timestamp by name", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"restore",
				"parent-tots",
				"^parent@2021-01-01T00:00:00.000Z",
				"--project-id",
				"test",
			],
			{
				mockDir: "restore",
			},
		);
	});

	test("restore to another branch head", async ({ testCliCommand }) => {
		await testCliCommand(
			[
				"branches",
				"restore",
				"br-another-branch-123456",
				"br-any-branch-123456",
				"--project-id",
				"test",
			],
			{
				mockDir: "restore",
			},
		);
	});

	test("restore with unexisted branch outputs error", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"restore",
				"unexisting-branch",
				"^parent",
				"--project-id",
				"test",
			],
			{
				mockDir: "restore",
				code: 1,
				stderr: `ERROR: Branch unexisting-branch not found.
               Available branches: self-tolsn-123456, any-branch, parent-tots, another-branch`,
			},
		);
	});

	/* set expiration */

	test("set expiration date", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"set-expiration",
			"br-sunny-branch-123456",
			"--project-id",
			"test",
			"--expires-at",
			"2024-12-31T23:59:59Z",
		]);
	});

	test("remove expiration date", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"set-expiration",
			"br-sunny-branch-123456",
			"--project-id",
			"test",
		]);
	});

	test("set expiration by branch name", async ({ testCliCommand }) => {
		await testCliCommand([
			"branches",
			"set-expiration",
			"test_branch",
			"--project-id",
			"test",
			"--expires-at",
			"2024-12-31T23:59:59Z",
		]);
	});

	test("set expiration rejects a value that is not a date", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"set-expiration",
				"br-sunny-branch-123456",
				"--project-id",
				"test",
				"--expires-at",
				"not-a-date",
			],
			{
				code: 1,
				stderr: 'ERROR: Invalid --expires-at value: "not-a-date". Use an RFC 3339 timestamp, e.g. 2025-12-31T23:59:59Z.',
			},
		);
	});

	test("create rejects an --expires-at that is not a date", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"create",
				"--project-id",
				"test",
				"--expires-at",
				"not-a-date",
			],
			{
				code: 1,
				stderr: 'ERROR: Invalid --expires-at value: "not-a-date". Use an RFC 3339 timestamp, e.g. 2025-12-31T23:59:59Z.',
			},
		);
	});

	test("create rejects an --annotation that is not JSON", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"create",
				"--project-id",
				"test",
				"--annotation",
				"not-json",
			],
			{
				code: 1,
				stderr: expect.stringContaining(
					"ERROR: Failed to parse --annotation JSON:",
				),
			},
		);
	});

	test("set expiration fails on default branch", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"set-expiration",
				"br-main-branch-123456",
				"--project-id",
				"test",
				"--expires-at",
				"2024-12-31T23:59:59Z",
			],
			{
				code: 1,
				stderr: "ERROR: Default branch cannot have an expiration date",
			},
		);
	});

	test("set expiration fails on default branch by name", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"set-expiration",
				"main",
				"--project-id",
				"test",
				"--expires-at",
				"2024-12-31T23:59:59Z",
			],
			{
				code: 1,
				stderr: "ERROR: Default branch cannot have an expiration date",
			},
		);
	});

	test("set expiration fails on protected branch", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"set-expiration",
				"br-protected-branch-123456",
				"--project-id",
				"test",
				"--expires-at",
				"2024-12-31T23:59:59Z",
			],
			{
				code: 1,
				stderr: "ERROR: Protected branch cannot have an expiration date",
			},
		);
	});

	test("set expiration fails on protected branch by name", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"branches",
				"set-expiration",
				"protected_branch",
				"--project-id",
				"test",
				"--expires-at",
				"2024-12-31T23:59:59Z",
			],
			{
				code: 1,
				stderr: "ERROR: Protected branch cannot have an expiration date",
			},
		);
	});

	test("schema-diff resolves a later-page context branch when comparing against page-one", async ({
		testCliCommand,
	}) => {
		const dir = mkdtempSync(join(tmpdir(), "neonctl-schema-diff-"));
		const ctx = join(dir, ".neon");
		writeFileSync(
			ctx,
			JSON.stringify({
				orgId: "org-7",
				projectId: "proj-paged-branches",
				branch: "page-two",
			}),
		);
		try {
			const { stderr } = await testCliCommand(
				["branches", "schema-diff", "page-one", "--context-file", ctx],
				{ snapshot: false },
			);
			expect(stderr).not.toContain("Branch page-two not found");
			expect(stderr).not.toContain("Available branches: page-one");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("NO_COLOR removes colors from branch table and schema-diff output", async ({
		testCliCommand,
	}) => {
		const env = { FORCE_COLOR: "1", NO_COLOR: "1" };
		const list = await testCliCommand(
			["branches", "list", "--project-id", "test"],
			{ outputTable: true, snapshot: false, env },
		);
		expect(list.stdout).toContain("[default] main");
		expect(list.stdout).not.toMatch(/\u001b\[/);
		const diff = await testCliCommand(
			[
				"branches",
				"schema-diff",
				"page-one",
				"page-two",
				"--project-id",
				"proj-paged-branches",
			],
			{ outputTable: true, snapshot: false, env },
		);
		expect(diff.stdout).not.toMatch(/\u001b\[/);
	});

	test("schema-diff/table says when the schemas match", async ({
		testCliCommand,
	}) => {
		const { stderr } = await testCliCommand(
			[
				"branches",
				"schema-diff",
				"page-one",
				"page-two",
				"--project-id",
				"proj-paged-branches",
			],
			{ outputTable: true, snapshot: false },
		);
		expect(stderr).toContain(
			"No schema differences for database neondb between page-one and page-two.",
		);
	});
});

describe("branches without --project-id", () => {
	test("refuses to guess a project when the user belongs to several organizations", async ({
		testCliCommand,
	}) => {
		const paths: string[] = [];
		await testCliCommand(["branches", "list"], {
			mockDir: "multi_org_one_project_in_default_scope",
			code: 1,
			snapshot: false,
			stderr: "ERROR: Multiple organizations found, please provide a project with the --project-id option (or NEON_PROJECT_ID), or an organization with the --org-id option",
			onRequest: (request) => paths.push(request.path),
		});
		expect(paths).not.toContain("/projects");
		expect(paths).not.toContain("/projects/proj-default-scope/branches");
	});

	test("uses NEON_PROJECT_ID instead of guessing across organizations", async ({
		testCliCommand,
	}) => {
		const paths: string[] = [];
		await testCliCommand(["branches", "list"], {
			mockDir: "multi_org_one_project_in_default_scope",
			env: { NEON_PROJECT_ID: "proj-other-org" },
			output: "json",
			snapshot: false,
			stdout: expect.stringContaining("br-other-org-main-123456"),
			onRequest: (request) => paths.push(request.path),
		});
		expect(paths).toContain("/projects/proj-other-org/branches");
		expect(paths).not.toContain("/users/me/organizations");
		expect(paths).not.toContain("/projects");
	});

	test("names NEON_PROJECT_ID when the API rejects the project it supplied", async ({
		testCliCommand,
	}) => {
		const { stderr } = await testCliCommand(["branches", "list"], {
			mockDir: "multi_org_one_project_in_default_scope",
			env: { NEON_PROJECT_ID: "proj-missing" },
			code: 1,
			snapshot: false,
		});
		expect(stderr).toContain(
			"The project ID proj-missing came from NEON_PROJECT_ID. Unset it, or pass --project-id.",
		);
	});

	test("does not name NEON_PROJECT_ID when --project-id supplied the rejected project", async ({
		testCliCommand,
	}) => {
		const { stderr } = await testCliCommand(
			["branches", "list", "--project-id", "proj-missing"],
			{
				mockDir: "multi_org_one_project_in_default_scope",
				env: { NEON_PROJECT_ID: "proj-other-org" },
				code: 1,
				snapshot: false,
			},
		);
		expect(stderr).not.toContain("NEON_PROJECT_ID");
	});

	test("does not name NEON_PROJECT_ID when a resource inside its project is missing", async ({
		testCliCommand,
	}) => {
		const paths: string[] = [];
		const { stderr } = await testCliCommand(
			["databases", "delete", "nope", "--branch", "main"],
			{
				mockDir: "multi_org_one_project_in_default_scope",
				env: { NEON_PROJECT_ID: "proj-other-org" },
				code: 1,
				snapshot: false,
				onRequest: (request) => paths.push(request.path),
			},
		);
		expect(paths).toContain("/projects/proj-other-org/branches");
		expect(paths).toContain(
			"/projects/proj-other-org/branches/br-other-org-main-123456/databases/nope",
		);
		expect(stderr).not.toContain("NEON_PROJECT_ID");
	});

	test("--org-id auto-detects that organization's project instead of reading NEON_PROJECT_ID", async ({
		testCliCommand,
	}) => {
		const paths: string[] = [];
		await testCliCommand(
			["branches", "list", "--org-id", "org-default-scope"],
			{
				mockDir: "multi_org_one_project_in_default_scope",
				env: { NEON_PROJECT_ID: "proj-other-org" },
				output: "json",
				snapshot: false,
				stdout: expect.stringContaining("br-default-scope-main-123456"),
				onRequest: (request) => paths.push(request.path),
			},
		);
		expect(paths).toContain("/projects/proj-default-scope/branches");
		expect(paths).not.toContain("/projects/proj-other-org/branches");
	});

	test("--project-id wins over NEON_PROJECT_ID", async ({
		testCliCommand,
	}) => {
		const paths: string[] = [];
		await testCliCommand(
			["branches", "list", "--project-id", "proj-default-scope"],
			{
				mockDir: "multi_org_one_project_in_default_scope",
				env: { NEON_PROJECT_ID: "proj-other-org" },
				output: "json",
				snapshot: false,
				onRequest: (request) => paths.push(request.path),
			},
		);
		expect(paths).toContain("/projects/proj-default-scope/branches");
		expect(paths).not.toContain("/projects/proj-other-org/branches");
	});

	describe("NEON_PROJECT_ID and a .neon linked to another project", () => {
		const linkedContext = () => {
			const dir = mkdtempSync(join(tmpdir(), "neonctl-env-project-"));
			const ctx = join(dir, ".neon");
			writeFileSync(
				ctx,
				JSON.stringify({
					projectId: "proj-default-scope",
					branch: "dev",
				}),
			);
			return { ctx, cleanup: () => rmSync(dir, { recursive: true }) };
		};

		test("uses the linked project", async ({ testCliCommand }) => {
			const { ctx, cleanup } = linkedContext();
			const paths: string[] = [];
			await testCliCommand(["branches", "list", "--context-file", ctx], {
				mockDir: "multi_org_one_project_in_default_scope",
				env: { NEON_PROJECT_ID: "proj-other-org" },
				output: "json",
				snapshot: false,
				onRequest: (request) => paths.push(request.path),
			});
			cleanup();
			expect(paths).toContain("/projects/proj-default-scope/branches");
			expect(paths).not.toContain("/projects/proj-other-org/branches");
		});

		test("the shell-prompt probe prints .neon's pinned branch", async ({
			testCliCommand,
		}) => {
			const { ctx, cleanup } = linkedContext();
			const { stdout, stderr } = await testCliCommand(
				["status", "--current-branch", "--context-file", ctx],
				{ env: { NEON_PROJECT_ID: "proj-other-org" }, snapshot: false },
			);
			cleanup();
			expect(stdout.trim()).toBe("dev");
			expect(stderr).toBe("");
		});
	});

	test("uses the only project of the organization given with --org-id", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["branches", "list", "--org-id", "org-other"], {
			mockDir: "multi_org_one_project_in_default_scope",
			output: "json",
			snapshot: false,
			stdout: expect.stringContaining("br-other-org-main-123456"),
		});
	});

	test("uses the only project when the user belongs to one organization", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["branches", "list"], {
			mockDir: "single_org",
			output: "json",
			snapshot: false,
			stdout: expect.stringContaining("br-main-branch-123456"),
		});
	});
});
