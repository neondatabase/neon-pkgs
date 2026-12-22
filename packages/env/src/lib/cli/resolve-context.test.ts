import { afterEach, describe, expect, test } from "vitest";
import { makeTempRepo } from "../test-utils.js";
import { resolveContext } from "./resolve-context.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.shift()?.();
});

function setup(files: Record<string, string | null>) {
	const repo = makeTempRepo(files);
	cleanups.push(repo.cleanup);
	return repo.root;
}

/** An env with every NEON_* key explicitly unset, so the test controls precedence. */
const EMPTY_ENV: NodeJS.ProcessEnv = {};

describe("resolveContext — precedence", () => {
	test("explicit options win over env and file", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": JSON.stringify({
				projectId: "proj-file",
				branchId: "br-file",
			}),
		});
		const result = resolveContext({
			cwd: root,
			projectId: "proj-opt",
			branch: "br-opt",
			env: {
				NEON_PROJECT_ID: "proj-env",
				NEON_BRANCH_ID: "br-env",
			},
		});
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-opt",
				projectSource: "flag",
				branch: "br-opt",
				projectDir: root,
			},
		});
	});

	test("env branch vars win over the .neon file when no option is given", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": JSON.stringify({
				projectId: "proj-file",
				branchId: "br-file",
			}),
		});
		const result = resolveContext({
			cwd: root,
			env: { NEON_BRANCH_ID: "br-env" },
		});
		expect(result).toMatchObject({
			ok: true,
			context: { projectId: "proj-file", branch: "br-env" },
		});
	});

	test("NEON_BRANCH (name) resolves and wins over the file", () => {
		const root = setup({
			"package.json": "{}",
			".neon": JSON.stringify({
				projectId: "proj-file",
				branch: "br-file",
			}),
		});
		const result = resolveContext({
			cwd: root,
			env: { NEON_BRANCH: "feature-x" },
		});
		expect(result).toMatchObject({
			ok: true,
			context: { projectId: "proj-file", branch: "feature-x" },
		});
	});

	test("falls back to the legacy `branchId` field in the .neon file", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": JSON.stringify({
				projectId: "proj-file",
				branchId: "br-file",
			}),
		});
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-file",
				projectSource: "neon-file",
				branch: "br-file",
				projectDir: root,
			},
		});
	});

	test("prefers the `branch` field over the legacy `branchId`", () => {
		const root = setup({
			"package.json": "{}",
			".neon": JSON.stringify({
				projectId: "proj-file",
				branch: "main",
				branchId: "br-legacy",
			}),
		});
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-file",
				projectSource: "neon-file",
				branch: "main",
				projectDir: root,
			},
		});
	});
});

/**
 * The `neon` CLI's order (`enrichFromContext` in `packages/cli/src/context.ts`): `--project-id`,
 * then the closest `.neon`, then `NEON_PROJECT_ID`. Both CLIs run in the same directories, so
 * `neon env pull` and `neon-env run` must land on the same project.
 */
describe("resolveContext — project order matches the neon CLI", () => {
	const linked = () =>
		setup({
			"package.json": "{}",
			".neon": JSON.stringify({ projectId: "proj-file", branch: "main" }),
		});

	test("NEON_PROJECT_ID alone names the project", () => {
		const root = setup({ "package.json": "{}" });
		const result = resolveContext({
			cwd: root,
			branch: "main",
			env: { NEON_PROJECT_ID: "proj-env" },
		});
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-env",
				projectSource: "env",
				branch: "main",
				projectDir: root,
			},
		});
	});

	test(".neon wins over a NEON_PROJECT_ID that names another project, and says so", () => {
		const root = linked();
		const result = resolveContext({
			cwd: root,
			env: { NEON_PROJECT_ID: "proj-env" },
		});
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-file",
				projectSource: "neon-file",
				branch: "main",
				projectDir: root,
			},
			notice: "Using project proj-file from .neon. NEON_PROJECT_ID names proj-env; pass --project-id proj-env to use that project.",
		});
	});

	test("the notice names the .neon a nested directory found", () => {
		const root = setup({
			".neon/project.json": JSON.stringify({
				projectId: "proj-file",
				branch: "main",
			}),
			"apps/web/package.json": "{}",
		});
		const result = resolveContext({
			cwd: `${root}/apps/web`,
			env: { NEON_PROJECT_ID: "proj-env" },
		});
		expect(result.ok && result.notice).toBe(
			"Using project proj-file from ../../.neon/project.json. NEON_PROJECT_ID names proj-env; pass --project-id proj-env to use that project.",
		);
	});

	test("no notice when .neon and NEON_PROJECT_ID agree", () => {
		const root = linked();
		const result = resolveContext({
			cwd: root,
			env: { NEON_PROJECT_ID: " proj-file " },
		});
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-file",
				projectSource: "neon-file",
				branch: "main",
				projectDir: root,
			},
		});
	});

	test("--project-id wins over both, with no notice", () => {
		const root = linked();
		const result = resolveContext({
			cwd: root,
			projectId: "proj-flag",
			env: { NEON_PROJECT_ID: "proj-env" },
		});
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-flag",
				projectSource: "flag",
				branch: "main",
				projectDir: root,
			},
		});
	});

	test("a blank NEON_PROJECT_ID is unset", () => {
		const root = linked();
		expect(
			resolveContext({ cwd: root, env: { NEON_PROJECT_ID: "  " } }),
		).toEqual({
			ok: true,
			context: {
				projectId: "proj-file",
				projectSource: "neon-file",
				branch: "main",
				projectDir: root,
			},
		});
		const unlinked = setup({ "package.json": "{}" });
		const missing = resolveContext({
			cwd: unlinked,
			branch: "main",
			env: { NEON_PROJECT_ID: "" },
		});
		expect(missing.ok).toBe(false);
	});

	// The CLI skips the variable here to keep its single-project lookup for the organization.
	// neon-env has no such lookup, so the variable is the only candidate.
	test("an organization-only .neon still reads NEON_PROJECT_ID", () => {
		const root = setup({
			".neon": JSON.stringify({ orgId: "org-file", branch: "main" }),
		});
		const result = resolveContext({
			cwd: root,
			env: { NEON_PROJECT_ID: "proj-env" },
		});
		expect(result).toEqual({
			ok: true,
			context: {
				projectId: "proj-env",
				projectSource: "env",
				branch: "main",
				projectDir: root,
			},
		});
	});

	test("the missing-project message lists the sources in that order", () => {
		const root = setup({ "package.json": "{}" });
		const result = resolveContext({ cwd: root, branch: "main", env: {} });
		if (result.ok) throw new Error("expected failure");
		expect(result.missing).toEqual([
			"project id — pass `--project-id`, add `projectId` to `.neon` (run `npx neon link`), or set `NEON_PROJECT_ID`.",
		]);
	});
});

describe("resolveContext — .neon file discovery", () => {
	test("reads the bare `.neon` neonctl-convention file (branch name)", () => {
		// `neonctl link` writes a flat `.neon` with `branch` holding the branch *name*.
		const root = setup({
			"package.json": "{}",
			".neon": JSON.stringify({
				projectId: "p-bare",
				branch: "main",
			}),
		});
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		expect(result).toMatchObject({
			ok: true,
			context: { projectId: "p-bare", branch: "main" },
		});
	});

	test("prefers .neon/project.json over a bare .neon in the same dir", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": JSON.stringify({
				projectId: "p-dir",
				branchId: "br-dir",
			}),
		});
		// (A bare `.neon` file cannot coexist with a `.neon/` directory, so the
		// preference is exercised structurally by the dir form resolving first.)
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		expect(result).toMatchObject({
			ok: true,
			context: { projectId: "p-dir" },
		});
	});

	test("walks up from a nested dir to a workspace-root .neon", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": JSON.stringify({
				projectId: "p-root",
				branchId: "br-root",
			}),
			"packages/db/package.json": "{}",
		});
		const result = resolveContext({
			cwd: `${root}/packages/db`,
			env: EMPTY_ENV,
		});
		expect(result).toMatchObject({
			ok: true,
			context: {
				projectId: "p-root",
				branch: "br-root",
				projectDir: root,
			},
		});
	});

	test("without a .neon, the project directory is cwd", () => {
		const root = setup({ "packages/db/package.json": "{}" });
		const result = resolveContext({
			cwd: `${root}/packages/db`,
			projectId: "p-flag",
			branch: "main",
			env: EMPTY_ENV,
		});
		expect(result).toMatchObject({
			ok: true,
			context: { projectDir: `${root}/packages/db` },
		});
	});

	test("walks past a nested .git to the linked project's .neon, like the neon CLI", () => {
		const root = setup({
			".neon": JSON.stringify({ projectId: "p-root", branch: "main" }),
			"app/.git/HEAD": "ref: refs/heads/main\n",
		});
		const result = resolveContext({ cwd: `${root}/app`, env: EMPTY_ENV });
		expect(result).toMatchObject({
			ok: true,
			context: { projectId: "p-root", projectDir: root },
		});
	});

	test("treats malformed .neon JSON as absent", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": "{ not valid json",
		});
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		expect(result.ok).toBe(false);
	});

	test("ignores empty-string fields in the .neon file", () => {
		const root = setup({
			"package.json": "{}",
			".neon/project.json": JSON.stringify({
				projectId: "",
				branchId: "br-1",
			}),
		});
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		// projectId empty → unresolved; branchId present.
		expect(result.ok).toBe(false);
	});
});

describe("resolveContext — missing fields", () => {
	test("reports both missing when nothing resolves", () => {
		const root = setup({ "package.json": "{}" });
		const result = resolveContext({ cwd: root, env: EMPTY_ENV });
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected failure");
		expect(result.missing).toHaveLength(2);
		expect(result.missing[0]).toContain("project id");
		expect(result.missing[1]).toContain("branch");
	});

	test("reports only branch missing when projectId resolves", () => {
		const root = setup({ "package.json": "{}" });
		const result = resolveContext({
			cwd: root,
			projectId: "p",
			env: EMPTY_ENV,
		});
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected failure");
		expect(result.missing).toHaveLength(1);
		expect(result.missing[0]).toContain("branch");
	});

	test("reports only project missing when branch resolves", () => {
		const root = setup({ "package.json": "{}" });
		const result = resolveContext({
			cwd: root,
			branch: "br-1",
			env: EMPTY_ENV,
		});
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected failure");
		expect(result.missing).toHaveLength(1);
		expect(result.missing[0]).toContain("project id");
	});

	test("trims whitespace-only values to missing", () => {
		const root = setup({ "package.json": "{}" });
		const result = resolveContext({
			cwd: root,
			projectId: "   ",
			branch: "  ",
			env: EMPTY_ENV,
		});
		expect(result.ok).toBe(false);
	});
});
