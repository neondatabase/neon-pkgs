import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	applyContext,
	contextFileFlagPassed,
	currentContextFile,
	enrichFromContext,
	ensureGitignored,
	genTypesDbUrl,
	gitBranchMap,
	gitBranchMapping,
	isAskCommand,
	isCurrentBranchProbe,
	isFeedbackCommand,
	isGenTypesDbUrl,
	isInspectDbUrl,
	isMcpOauth,
	isPluginsCommand,
	isSkillsCommand,
	isUnfollowedGitHookSync,
	nestedProjectRoot,
	nestedProjectWarning,
	readContextFile,
	setGitBranchMap,
	setGitBranchMapping,
	setGitFollow,
	walkContextFile,
} from "./context.js";

describe("isCurrentBranchProbe", () => {
	test("true only when --current-branch is set on `status` or `config`", () => {
		expect(
			isCurrentBranchProbe({ _: ["status"], currentBranch: true }),
		).toBe(true);
		expect(
			isCurrentBranchProbe({
				_: ["config", "status"],
				currentBranch: true,
			}),
		).toBe(true);
	});

	test("false without the flag", () => {
		expect(isCurrentBranchProbe({ _: ["status"] })).toBe(false);
		expect(
			isCurrentBranchProbe({
				_: ["config", "status"],
				currentBranch: false,
			}),
		).toBe(false);
	});

	test("false for unrelated commands even with the flag (no auth/analytics skip)", () => {
		expect(
			isCurrentBranchProbe({
				_: ["projects", "list"],
				currentBranch: true,
			}),
		).toBe(false);
		expect(isCurrentBranchProbe({ _: [], currentBranch: true })).toBe(
			false,
		);
	});

	test("false for other `config` subcommands even with the flag (config plan/apply)", () => {
		// `--current-branch` is undefined on these, but non-strict yargs still parses
		// it; the probe must NOT match, or `config plan` would skip auth and crash.
		expect(
			isCurrentBranchProbe({
				_: ["config", "plan"],
				currentBranch: true,
			}),
		).toBe(false);
		expect(
			isCurrentBranchProbe({
				_: ["config", "apply"],
				currentBranch: true,
			}),
		).toBe(false);
		expect(
			isCurrentBranchProbe({ _: ["config"], currentBranch: true }),
		).toBe(false);
	});
});

describe("enrichFromContext", () => {
	test("init does not inherit project, org, or branch from .neon", () => {
		const dir = mkdtempSync(join(tmpdir(), "neon-init-enrich-"));
		const contextFile = join(dir, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({
				orgId: "org-file",
				projectId: "proj-file",
				branch: "main",
				branchId: "br-legacy",
			})}\n`,
		);
		const args = {
			_: ["init"],
			contextFile,
		} as Parameters<typeof enrichFromContext>[0];
		enrichFromContext(args);
		expect(args).not.toHaveProperty("orgId");
		expect(args).not.toHaveProperty("projectId");
		expect(args).not.toHaveProperty("branch");
		rmSync(dir, { recursive: true, force: true });
	});

	test("other commands still inherit identifiers, including legacy branchId", () => {
		const dir = mkdtempSync(join(tmpdir(), "neon-proj-enrich-"));
		const contextFile = join(dir, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({
				orgId: "org-file",
				projectId: "proj-file",
				branchId: "br-legacy",
			})}\n`,
		);
		const args = {
			_: ["projects"],
			contextFile,
		} as Parameters<typeof enrichFromContext>[0];
		enrichFromContext(args);
		expect(args.orgId).toBe("org-file");
		expect(args.projectId).toBe("proj-file");
		expect(args.branch).toBe("br-legacy");
		rmSync(dir, { recursive: true, force: true });
	});

	const enrichWithPinnedBranch = (args: Record<string, unknown>) => {
		const dir = mkdtempSync(join(tmpdir(), "neon-name-enrich-"));
		const contextFile = join(dir, ".neon");
		writeFileSync(
			contextFile,
			`${JSON.stringify({ projectId: "proj-file", branch: "dev" })}\n`,
		);
		const enriched = { ...args, contextFile } as Parameters<
			typeof enrichFromContext
		>[0];
		enrichFromContext(enriched);
		rmSync(dir, { recursive: true, force: true });
		return enriched;
	};

	test.each([
		[["databases", "create"], { name: "app" }],
		[["roles", "create"], { name: "app" }],
		[["snapshots", "create"], { name: "pre-migration" }],
		[["triggers", "create"], { name: "nightly" }],
	])("%j with %j inherits the pinned branch", (command, flags) => {
		expect(enrichWithPinnedBranch({ _: command, ...flags }).branch).toBe(
			"dev",
		);
	});

	test.each([
		[["branches", "get"], { id: "main" }],
		[["branch", "create"], { name: "feature" }],
		[["checkout"], { id: "main" }],
	])("%j with %j does not inherit the pinned branch", (command, flags) => {
		expect(
			enrichWithPinnedBranch({ _: command, ...flags }),
		).not.toHaveProperty("branch");
	});

	describe("NEON_PROJECT_ID", () => {
		afterEach(() => {
			delete process.env.NEON_PROJECT_ID;
		});

		test("--project-id wins over NEON_PROJECT_ID", () => {
			process.env.NEON_PROJECT_ID = "proj-env";
			expect(
				enrichWithPinnedBranch({
					_: ["branches"],
					projectId: "proj-flag",
				}).projectId,
			).toBe("proj-flag");
		});

		test(".neon wins over NEON_PROJECT_ID and keeps its pinned branch", () => {
			process.env.NEON_PROJECT_ID = "proj-env";
			const enriched = enrichWithPinnedBranch({
				_: ["databases", "list"],
			});
			expect(enriched.projectId).toBe("proj-file");
			expect(enriched.branch).toBe("dev");
		});

		const enrichWithoutProjectInContext = (
			args: Record<string, unknown>,
		) => {
			const dir = mkdtempSync(join(tmpdir(), "neon-env-enrich-"));
			const enriched = {
				...args,
				contextFile: join(dir, ".neon"),
			} as Parameters<typeof enrichFromContext>[0];
			enrichFromContext(enriched);
			rmSync(dir, { recursive: true, force: true });
			return enriched;
		};

		test("fills the project when .neon names none", () => {
			process.env.NEON_PROJECT_ID = "proj-env";
			const enriched = enrichWithoutProjectInContext({
				_: ["databases", "list"],
			});
			expect(enriched.projectId).toBe("proj-env");
			expect(enriched.branch).toBeUndefined();
		});

		test("is not read when --org-id was passed", () => {
			process.env.NEON_PROJECT_ID = "proj-env";
			const enriched = enrichWithoutProjectInContext({
				_: ["databases", "list"],
				orgId: "org-flag",
			});
			expect(enriched.projectId).toBeUndefined();
			expect(enriched.orgId).toBe("org-flag");
		});

		test("is not read when .neon names only an organization", () => {
			process.env.NEON_PROJECT_ID = "proj-env";
			const dir = mkdtempSync(join(tmpdir(), "neon-env-enrich-org-"));
			const contextFile = join(dir, ".neon");
			writeFileSync(contextFile, JSON.stringify({ orgId: "org-file" }));
			const enriched = {
				_: ["databases", "list"],
				contextFile,
			} as Parameters<typeof enrichFromContext>[0];
			enrichFromContext(enriched);
			rmSync(dir, { recursive: true, force: true });
			expect(enriched.projectId).toBeUndefined();
			expect(enriched.orgId).toBe("org-file");
		});

		test("ignores a blank value", () => {
			process.env.NEON_PROJECT_ID = " ";
			expect(
				enrichWithoutProjectInContext({ _: ["databases", "list"] })
					.projectId,
			).toBeUndefined();
		});

		test.each([
			[["link"]],
			[["set-context"]],
			[["init"]],
			[["api-keys", "create"]],
			[["profile", "create"]],
			[["mcp"]],
		])("%j does not read it", (command) => {
			process.env.NEON_PROJECT_ID = "proj-env";
			expect(
				enrichWithoutProjectInContext({ _: command }),
			).not.toHaveProperty("projectId");
		});
	});
});

describe("isSkillsCommand", () => {
	test("true for skills and skills update", () => {
		expect(isSkillsCommand({ _: ["skills"] })).toBe(true);
		expect(isSkillsCommand({ _: ["skills", "update"] })).toBe(true);
		expect(isSkillsCommand({ _: ["skill"] })).toBe(true);
		expect(isSkillsCommand({ _: ["skill", "update"] })).toBe(true);
	});

	test("false for other commands", () => {
		expect(isSkillsCommand({ _: ["mcp"] })).toBe(false);
		expect(isSkillsCommand({ _: ["init"] })).toBe(false);
		expect(isSkillsCommand({ _: ["plugins"] })).toBe(false);
	});
});

describe("isAskCommand", () => {
	test("true for ask", () => {
		expect(isAskCommand({ _: ["ask"] })).toBe(true);
		expect(isAskCommand({ _: ["ask", "extra"] })).toBe(true);
	});

	test("false for other commands", () => {
		expect(isAskCommand({ _: ["skills"] })).toBe(false);
		expect(isAskCommand({ _: ["mcp"] })).toBe(false);
		expect(isAskCommand({ _: ["init"] })).toBe(false);
	});
});

describe("isFeedbackCommand", () => {
	test("true only for feedback", () => {
		expect(isFeedbackCommand({ _: ["feedback"] })).toBe(true);
		expect(isFeedbackCommand({ _: ["ask"] })).toBe(false);
		expect(isFeedbackCommand({ _: ["projects"] })).toBe(false);
	});
});

describe("isInspectDbUrl", () => {
	test("is true for inspect and inspection with a nonempty --db-url", () => {
		expect(
			isInspectDbUrl({
				_: ["inspect", "db", "table-sizes"],
				dbUrl: "postgresql://localhost/postgres",
			}),
		).toBe(true);
		expect(
			isInspectDbUrl({
				_: ["inspection", "db", "locks"],
				dbUrl: "postgresql://localhost/postgres",
			}),
		).toBe(true);
	});

	test("is false without a nonempty --db-url or on another command", () => {
		expect(isInspectDbUrl({ _: ["inspect", "db", "table-sizes"] })).toBe(
			false,
		);
		expect(
			isInspectDbUrl({
				_: ["inspect", "db", "table-sizes"],
				dbUrl: "",
			}),
		).toBe(false);
		expect(
			isInspectDbUrl({
				_: ["projects", "list"],
				dbUrl: "postgresql://localhost/postgres",
			}),
		).toBe(false);
	});
});

describe("isGenTypesDbUrl", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("a blank --db-url does not skip auth", () => {
		vi.stubEnv("DATABASE_URL", "");
		expect(
			isGenTypesDbUrl({ _: ["data-api", "gen-types"], dbUrl: " " }),
		).toBe(false);
	});

	test("a nonempty DATABASE_URL skips auth when --db-url is absent", () => {
		vi.stubEnv("DATABASE_URL", "postgresql://localhost/postgres");
		expect(isGenTypesDbUrl({ _: ["data-api", "gen-types"] })).toBe(true);
		expect(isGenTypesDbUrl({ _: ["data-api", "get"] })).toBe(false);
	});

	test.each([
		["--branch", "preview"],
		["--branch=preview"],
		["--project-id", "p"],
		["--database", "d"],
		["--database-name", "d"],
		["--role-name", "r"],
	])("explicit Neon flag %s beats DATABASE_URL, so auth is required", (...flag) => {
		vi.stubEnv("DATABASE_URL", "postgresql://localhost/postgres");
		const argv = ["node", "neon", "data-api", "gen-types", ...flag];
		expect(genTypesDbUrl({}, argv)).toBeUndefined();
		const original = process.argv;
		process.argv = argv;
		try {
			expect(isGenTypesDbUrl({ _: ["data-api", "gen-types"] })).toBe(
				false,
			);
		} finally {
			process.argv = original;
		}
	});

	test("--db-url beats both DATABASE_URL and explicit Neon flags", () => {
		vi.stubEnv("DATABASE_URL", "postgresql://env/postgres");
		expect(
			genTypesDbUrl({ dbUrl: " postgresql://flag/db " }, [
				"--branch",
				"preview",
			]),
		).toBe("postgresql://flag/db");
	});

	test("is true for data-api gen-types with a nonempty --db-url", () => {
		expect(
			isGenTypesDbUrl({
				_: ["data-api", "gen-types"],
				dbUrl: "postgresql://localhost/postgres",
			}),
		).toBe(true);
	});

	test("is false without a nonempty --db-url or on another command", () => {
		vi.stubEnv("DATABASE_URL", "");
		expect(isGenTypesDbUrl({ _: ["data-api", "gen-types"] })).toBe(false);
		expect(
			isGenTypesDbUrl({ _: ["data-api", "gen-types"], dbUrl: "" }),
		).toBe(false);
		expect(
			isGenTypesDbUrl({
				_: ["data-api", "get"],
				dbUrl: "postgresql://localhost/postgres",
			}),
		).toBe(false);
	});
});

describe("isPluginsCommand", () => {
	test("true for plugins", () => {
		expect(isPluginsCommand({ _: ["plugins"] })).toBe(true);
		expect(isPluginsCommand({ _: ["plugin"] })).toBe(true);
	});

	test("false for other commands", () => {
		expect(isPluginsCommand({ _: ["skills"] })).toBe(false);
		expect(isPluginsCommand({ _: ["mcp"] })).toBe(false);
		expect(isPluginsCommand({ _: ["init"] })).toBe(false);
	});
});

describe("isMcpOauth", () => {
	const originalArgv = process.argv;

	afterEach(() => {
		process.argv = originalArgv;
	});

	test("is true for --oauth and --oauth=true", () => {
		process.argv = ["node", "neon", "mcp", "--oauth"];
		expect(isMcpOauth({ _: ["mcp"] })).toBe(true);
		process.argv = ["node", "neon", "mcp", "--oauth=true"];
		expect(isMcpOauth({ _: ["mcp"] })).toBe(true);
	});

	test("is false for --oauth=false and `--oauth false`", () => {
		process.argv = ["node", "neon", "mcp", "--oauth=false"];
		expect(isMcpOauth({ _: ["mcp"] })).toBe(false);
		process.argv = ["node", "neon", "mcp", "--oauth", "false"];
		expect(isMcpOauth({ _: ["mcp"] })).toBe(false);
	});
});

const createBoundedWindowsResolver = () => {
	let terminalParentResolutions = 0;

	return {
		resolvePath: (...paths: string[]) => {
			const resolved = win32.resolve(...paths);
			const currentDir = paths[0];
			if (
				currentDir !== undefined &&
				paths.at(-1) === ".." &&
				resolved === currentDir
			) {
				terminalParentResolutions += 1;
				if (terminalParentResolutions > 1) {
					throw new Error(
						"Context walk did not stop at the filesystem root.",
					);
				}
			}
			return resolved;
		},
		terminalParentResolutions: () => terminalParentResolutions,
	};
};

describe("walkContextFile with Windows path semantics", () => {
	const root = win32.normalize("/");
	const home = "C:\\Users\\test-user";

	test("terminates after reaching a drive root from a nested directory", () => {
		const cwd = "C:\\workspace\\nested";
		const { resolvePath, terminalParentResolutions } =
			createBoundedWindowsResolver();

		expect(walkContextFile(cwd, root, home, resolvePath, () => false)).toBe(
			win32.resolve(cwd, ".neon"),
		);
		expect(terminalParentResolutions()).toBe(1);
	});

	test("terminates when invoked directly at a drive root", () => {
		const cwd = "D:\\";
		const { resolvePath, terminalParentResolutions } =
			createBoundedWindowsResolver();

		expect(walkContextFile(cwd, root, home, resolvePath, () => false)).toBe(
			win32.resolve(cwd, ".neon"),
		);
		expect(terminalParentResolutions()).toBe(1);
	});

	test("terminates after reaching a UNC share root", () => {
		const cwd = "\\\\server\\share\\workspace\\nested";
		const { resolvePath, terminalParentResolutions } =
			createBoundedWindowsResolver();

		expect(walkContextFile(cwd, root, home, resolvePath, () => false)).toBe(
			win32.resolve(cwd, ".neon"),
		);
		expect(terminalParentResolutions()).toBe(1);
	});

	test("uses a context file found before the root", () => {
		const cwd = "C:\\workspace\\nested";
		const contextFile = "C:\\workspace\\.neon";
		const { resolvePath, terminalParentResolutions } =
			createBoundedWindowsResolver();

		expect(
			walkContextFile(
				cwd,
				root,
				home,
				resolvePath,
				(file) => file === contextFile,
			),
		).toBe(contextFile);
		expect(terminalParentResolutions()).toBe(0);
	});

	test("does not inspect a context file in the home directory", () => {
		const cwd = "C:\\Users\\test-user\\workspace";
		const inspectedFiles: string[] = [];
		const { resolvePath, terminalParentResolutions } =
			createBoundedWindowsResolver();

		walkContextFile(cwd, root, home, resolvePath, (file) => {
			inspectedFiles.push(file);
			return false;
		});

		expect(inspectedFiles).toEqual([
			"C:\\Users\\test-user\\workspace\\.neon",
		]);
		expect(terminalParentResolutions()).toBe(0);
	});
});

describe("currentContextFile", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-ctx-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	test("defaults to <cwd>/.neon when no .neon exists anywhere upward", () => {
		const sub = join(workspace, "sub");
		mkdirSync(sub);
		expect(currentContextFile(sub)).toBe(join(sub, ".neon"));
	});

	test("walks up to an existing .neon in a parent directory", () => {
		writeFileSync(
			join(workspace, ".neon"),
			JSON.stringify({ projectId: "parent-project" }),
		);
		const sub = join(workspace, "nested", "deeper");
		mkdirSync(sub, { recursive: true });
		expect(currentContextFile(sub)).toBe(join(workspace, ".neon"));
	});

	test("does NOT walk up for unrelated project markers (package.json, .git)", () => {
		// Regression: previously `currentContextFile` treated `package.json` and
		// `.git` as project markers and walked up to them, which made
		// `neonctl link` from a fresh sub-directory inside an existing repo land
		// its `.neon` at the parent repo's root instead of the cwd.
		writeFileSync(join(workspace, "package.json"), "{}");
		mkdirSync(join(workspace, ".git"));
		const sub = join(workspace, "fresh-sub");
		mkdirSync(sub);
		expect(currentContextFile(sub)).toBe(join(sub, ".neon"));
	});
});

describe("nestedProjectRoot", () => {
	let workspace: string;
	let parentCtx: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-nested-"));
		parentCtx = join(workspace, ".neon");
		writeFileSync(
			parentCtx,
			JSON.stringify({ projectId: "parent-project" }),
		);
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	const app = (configFile = "neon.ts"): string => {
		const dir = join(workspace, "my-app");
		mkdirSync(dir);
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, configFile), "export default {};\n");
		return dir;
	};

	test.each([
		"neon.ts",
		"neon.mts",
		"neon.js",
		"neon.mjs",
	])("finds an app with package.json and %s while the walk still reaches the parent .neon", (configFile) => {
		const dir = app(configFile);
		expect(currentContextFile(dir)).toBe(parentCtx);
		expect(nestedProjectRoot(dir, parentCtx)).toEqual({ dir, configFile });
	});

	test("finds the app from one of its subdirectories", () => {
		const src = join(app(), "src");
		mkdirSync(src);
		expect(nestedProjectRoot(src, currentContextFile(src))).toEqual({
			dir: join(workspace, "my-app"),
			configFile: "neon.ts",
		});
	});

	test("finds nothing once the app has its own .neon", () => {
		const dir = app();
		writeFileSync(join(dir, ".neon"), "{}");
		expect(nestedProjectRoot(dir, currentContextFile(dir))).toBeUndefined();
	});

	test("finds nothing in a workspace package with only package.json", () => {
		const web = join(workspace, "apps", "web");
		mkdirSync(web, { recursive: true });
		writeFileSync(join(web, "package.json"), "{}");
		expect(nestedProjectRoot(web, parentCtx)).toBeUndefined();
	});

	test("finds nothing in a client module directory without package.json", () => {
		const lib = join(workspace, "src", "lib");
		mkdirSync(lib, { recursive: true });
		writeFileSync(join(lib, "neon.ts"), "export const client = {};\n");
		expect(nestedProjectRoot(lib, parentCtx)).toBeUndefined();
	});

	test("names the config file the app actually has", () => {
		const dir = app("neon.mjs");
		const nested = nestedProjectRoot(dir, parentCtx);
		if (!nested) throw new Error("expected a nested project");
		expect(nestedProjectWarning(dir, parentCtx, nested)).toContain(
			"this directory has its own package.json and neon.mjs.",
		);
	});

	test("finds nothing when the context file is not above the working directory", () => {
		const dir = app();
		expect(
			nestedProjectRoot(dir, join(tmpdir(), "elsewhere", ".neon")),
		).toBeUndefined();
	});
});

describe("contextFileFlagPassed", () => {
	test.each([
		[["node", "neon", "link", "--context-file", "../.neon"], true],
		[["node", "neon", "link", "--context-file=../.neon"], true],
		[["node", "neon", "link", "--contextFile", "../.neon"], true],
		[["node", "neon", "link", "--project-id", "p"], false],
	])("%j -> %s", (argv, expected) => {
		expect(contextFileFlagPassed(argv)).toBe(expected);
	});
});

describe("ensureGitignored", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-gi-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	test("creates a .gitignore listing .neon when none exists", () => {
		const contextFile = join(workspace, ".neon");
		ensureGitignored(contextFile);
		const gitignore = readFileSync(join(workspace, ".gitignore"), "utf-8");
		expect(gitignore).toBe(".neon\n");
	});

	test("appends .neon to an existing .gitignore that does not have it", () => {
		const gi = join(workspace, ".gitignore");
		writeFileSync(gi, "node_modules\ndist\n");
		ensureGitignored(join(workspace, ".neon"));
		expect(readFileSync(gi, "utf-8")).toBe("node_modules\ndist\n.neon\n");
	});

	test("does not duplicate .neon when already present", () => {
		const gi = join(workspace, ".gitignore");
		writeFileSync(gi, "node_modules\n.neon\ndist\n");
		ensureGitignored(join(workspace, ".neon"));
		expect(readFileSync(gi, "utf-8")).toBe("node_modules\n.neon\ndist\n");
	});

	test("tolerates a .gitignore that has no trailing newline", () => {
		const gi = join(workspace, ".gitignore");
		writeFileSync(gi, "node_modules");
		ensureGitignored(join(workspace, ".neon"));
		expect(readFileSync(gi, "utf-8")).toBe("node_modules\n.neon\n");
	});

	test("treats surrounding whitespace as part of the line", () => {
		const gi = join(workspace, ".gitignore");
		// Trailing spaces around the entry should still count as a match.
		writeFileSync(gi, "  .neon  \n");
		ensureGitignored(join(workspace, ".neon"));
		expect(readFileSync(gi, "utf-8")).toBe("  .neon  \n");
	});

	test("skips the entry when a glob already covers it, as git would", () => {
		const gi = join(workspace, ".gitignore");
		// `git check-ignore` reports `.neon` as ignored by `*.neon` (the `*` matches the
		// empty string), so appending `.neon` would only add a redundant line.
		writeFileSync(gi, "*.neon\n");
		ensureGitignored(join(workspace, ".neon"));
		expect(readFileSync(gi, "utf-8")).toBe("*.neon\n");
	});

	test("does NOT treat a path-scoped entry like foo/.neon as covering", () => {
		const gi = join(workspace, ".gitignore");
		writeFileSync(gi, "foo/.neon\n");
		ensureGitignored(join(workspace, ".neon"));
		expect(readFileSync(gi, "utf-8")).toBe("foo/.neon\n.neon\n");
	});

	test("covers a created .env with an existing .env* / *.local glob", () => {
		const gi = join(workspace, ".gitignore");
		writeFileSync(gi, "node_modules\n.env*\n");
		ensureGitignored(join(workspace, ".env.local"));
		expect(readFileSync(gi, "utf-8")).toBe("node_modules\n.env*\n");

		writeFileSync(gi, "*.local\n");
		ensureGitignored(join(workspace, ".env.local"));
		expect(readFileSync(gi, "utf-8")).toBe("*.local\n");
	});

	test("adds a created .env when nothing in .gitignore covers it", () => {
		const gi = join(workspace, ".gitignore");
		writeFileSync(gi, "node_modules\n.env.production\n");
		ensureGitignored(join(workspace, ".env.local"));
		expect(readFileSync(gi, "utf-8")).toBe(
			"node_modules\n.env.production\n.env.local\n",
		);
	});

	test("ignores comments and negations when deciding coverage", () => {
		const gi = join(workspace, ".gitignore");
		// `!` re-includes rather than ignores, and a comment is not a pattern at all —
		// neither may suppress the entry we need.
		writeFileSync(gi, "# .env.local\n!.env.local\n");
		ensureGitignored(join(workspace, ".env.local"));
		expect(readFileSync(gi, "utf-8")).toBe(
			"# .env.local\n!.env.local\n.env.local\n",
		);
	});
});

describe("applyContext", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-apply-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	test("scaffolds .gitignore only when the context file is created", () => {
		const file = join(workspace, ".neon");
		applyContext(file, {
			orgId: "org-x",
			projectId: "proj-y",
			branchId: "br-z",
		});
		expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
			orgId: "org-x",
			projectId: "proj-y",
			branchId: "br-z",
		});
		expect(readFileSync(join(workspace, ".gitignore"), "utf-8")).toBe(
			".neon\n",
		);
	});

	test("does NOT re-add .neon to .gitignore on updates to an existing file", () => {
		const file = join(workspace, ".neon");
		// First write creates the file and scaffolds .gitignore.
		applyContext(file, { projectId: "proj-y", branchId: "br-1" });
		// The user deliberately un-ignores .neon (e.g. to commit shared context).
		writeFileSync(join(workspace, ".gitignore"), "node_modules\n");

		// A subsequent update must NOT re-add the entry.
		applyContext(file, { projectId: "proj-y", branchId: "br-2" });

		expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
			projectId: "proj-y",
			branchId: "br-2",
		});
		expect(readFileSync(join(workspace, ".gitignore"), "utf-8")).toBe(
			"node_modules\n",
		);
	});

	test("preserves an existing git block when the caller omits one", () => {
		const file = join(workspace, ".neon");
		applyContext(file, {
			projectId: "proj-y",
			branch: "main",
			git: { follow: true, map: { feature: "preview-feature" } },
		});

		// A plain checkout/set-context write, with no `git` field at all.
		applyContext(file, { projectId: "proj-y", branch: "other" });

		expect(readContextFile(file)).toEqual({
			projectId: "proj-y",
			branch: "other",
			git: { follow: true, map: { feature: "preview-feature" } },
		});
	});

	test("drops the git block when the write changes projectId (mappings are project-scoped)", () => {
		const file = join(workspace, ".neon");
		applyContext(file, {
			projectId: "proj-y",
			git: { follow: true, map: { feature: "preview-feature" } },
		});

		// Re-pointing .neon at a different project must not carry the old project's git →
		// Neon name mappings into the new one (a same-named branch there was never mapped).
		applyContext(file, { projectId: "proj-z", branch: "main" });

		expect(readContextFile(file)).toEqual({
			projectId: "proj-z",
			branch: "main",
		});
	});

	test("preserves the git block across a write that keeps the same projectId", () => {
		const file = join(workspace, ".neon");
		applyContext(file, {
			projectId: "proj-y",
			git: { follow: true, map: { feature: "preview-feature" } },
		});

		applyContext(file, { projectId: "proj-y", branch: "other" });

		expect(readContextFile(file).git).toEqual({
			follow: true,
			map: { feature: "preview-feature" },
		});
	});

	test("replaces the git block when the caller provides one explicitly", () => {
		const file = join(workspace, ".neon");
		applyContext(file, {
			projectId: "proj-y",
			git: { follow: true, map: { feature: "preview-feature" } },
		});

		applyContext(file, { projectId: "proj-y", git: { follow: false } });

		expect(readContextFile(file).git).toEqual({ follow: false });
	});
});

describe("isUnfollowedGitHookSync", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-unfollowed-sync-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
		delete process.env.NEON_GIT_HOOK;
	});

	test("false for a manual `git sync` (no hook env flag), regardless of follow", () => {
		expect(isUnfollowedGitHookSync({ _: ["git", "sync"] }, workspace)).toBe(
			false,
		);
	});

	test("false for any command other than `git sync`, even hook-triggered", () => {
		process.env.NEON_GIT_HOOK = "1";
		expect(
			isUnfollowedGitHookSync({ _: ["git", "status"] }, workspace),
		).toBe(false);
		expect(isUnfollowedGitHookSync({ _: ["checkout"] }, workspace)).toBe(
			false,
		);
	});

	test("true when hook-triggered and this exact directory has no `.neon` at all", () => {
		process.env.NEON_GIT_HOOK = "1";
		expect(isUnfollowedGitHookSync({ _: ["git", "sync"] }, workspace)).toBe(
			true,
		);
	});

	test("true when hook-triggered and this directory's own `.neon` lacks git.follow", () => {
		process.env.NEON_GIT_HOOK = "1";
		writeFileSync(
			join(workspace, ".neon"),
			JSON.stringify({ projectId: "proj" }),
		);
		expect(isUnfollowedGitHookSync({ _: ["git", "sync"] }, workspace)).toBe(
			true,
		);
	});

	test("false when hook-triggered and this exact directory's `.neon` has git.follow: true", () => {
		process.env.NEON_GIT_HOOK = "1";
		writeFileSync(
			join(workspace, ".neon"),
			JSON.stringify({ projectId: "proj", git: { follow: true } }),
		);
		expect(isUnfollowedGitHookSync({ _: ["git", "sync"] }, workspace)).toBe(
			false,
		);
	});

	test("true even when a PARENT directory has git.follow: true (no walk-up)", () => {
		process.env.NEON_GIT_HOOK = "1";
		// An ancestor's `.neon` (e.g. a parent monorepo folder) must never authorize a
		// nested repo that has no `.neon` of its own — the usual walk-up resolution must
		// not be used for this check.
		writeFileSync(
			join(workspace, ".neon"),
			JSON.stringify({ projectId: "proj", git: { follow: true } }),
		);
		const nested = join(workspace, "nested-repo");
		mkdirSync(nested, { recursive: true });
		expect(isUnfollowedGitHookSync({ _: ["git", "sync"] }, nested)).toBe(
			true,
		);
	});
});

describe("git branch mapping helpers", () => {
	let workspace: string;
	let file: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "neonctl-git-map-"));
		file = join(workspace, ".neon");
		applyContext(file, { projectId: "proj-y" });
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	test("gitBranchMapping and gitBranchMap read from the context", () => {
		expect(gitBranchMapping({}, "feature")).toBeUndefined();
		expect(gitBranchMap({})).toEqual({});

		const context = { git: { map: { feature: "preview-feature" } } };
		expect(gitBranchMapping(context, "feature")).toBe("preview-feature");
		expect(gitBranchMapping(context, "other")).toBeUndefined();
		expect(gitBranchMap(context)).toEqual({ feature: "preview-feature" });
	});

	test("setGitBranchMapping records an entry, merging into any existing map", () => {
		setGitFollow(file, true);
		setGitBranchMapping(file, "feature-a", "preview-feature-a");
		setGitBranchMapping(file, "feature-b", "preview-feature-b");

		expect(readContextFile(file)).toEqual({
			projectId: "proj-y",
			git: {
				follow: true,
				map: {
					"feature-a": "preview-feature-a",
					"feature-b": "preview-feature-b",
				},
			},
		});
	});

	test("setGitBranchMap replaces the whole map, preserving follow", () => {
		setGitFollow(file, true);
		setGitBranchMapping(file, "feature-a", "preview-feature-a");

		setGitBranchMap(file, { "feature-c": "preview-feature-c" });

		expect(readContextFile(file).git).toEqual({
			follow: true,
			map: { "feature-c": "preview-feature-c" },
		});
	});

	test("setGitFollow toggles the flag, preserving the map", () => {
		setGitBranchMapping(file, "feature-a", "preview-feature-a");

		setGitFollow(file, false);

		expect(readContextFile(file).git).toEqual({
			follow: false,
			map: { "feature-a": "preview-feature-a" },
		});
	});
});
