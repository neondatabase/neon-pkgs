import { accessSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, normalize, relative, resolve, sep } from "node:path";
import type yargs from "yargs";

import { log } from "./log.js";
import { getCliName } from "./utils/cli_name.js";

/**
 * Git → Neon mapping persisted in `.neon` so `git checkout` can drive `neon checkout`.
 * The keys are git branch names; the **values are real Neon branch names** (valid slugs, the
 * same form stored in {@link Context.branch}). The map is built up as branches are resolved,
 * so a git branch always resolves to the same Neon branch on subsequent checkouts.
 */
export type GitContextConfig = {
	/** When true, the installed git `post-checkout` hook drives `neon git sync`. */
	follow?: boolean;
	/** git branch name -> Neon branch name (a valid Neon slug). */
	map?: Record<string, string>;
};

export type Context = {
	orgId?: string;
	projectId?: string;
	/**
	 * The pinned branch, stored as its **name** when known (nicer to read in
	 * `.neon`) or its id otherwise. Resolved to an id by the usual name-or-id
	 * resolution wherever a branch id is needed.
	 */
	branch?: string;
	/**
	 * Legacy field. Still read via {@link contextBranch} so older `.neon` files
	 * keep working, but new writes use {@link Context.branch}; the legacy field is
	 * dropped the next time the context is written.
	 */
	branchId?: string;
	/**
	 * Git → Neon workflow state (the branch mapping and `follow` flag). Preserved across
	 * writes by {@link applyContext} unless a caller explicitly provides a new `git` block,
	 * so project/org/branch updates (e.g. the deprecated `set-context`, or a plain `checkout`)
	 * never wipe the mapping.
	 */
	git?: GitContextConfig;
};

/**
 * The branch pinned in a context, reading the current `branch` field and
 * falling back to the legacy `branchId` so pre-migration `.neon` files keep
 * working.
 */
export const contextBranch = (context: Context): string | undefined =>
	context.branch ?? context.branchId;

const contextOrgId = (context: Context, projectId: unknown) =>
	projectId && projectId !== context.projectId ? undefined : context.orgId;

/**
 * True when the invocation is the offline "current branch" probe:
 * `(config) status --current-branch`. This mode only reads the pinned branch
 * from the local `.neon` file (for shell prompts like starship), so it MUST
 * NOT touch the network — several middlewares (auth, analytics, single-project
 * resolution) consult this to early-return and skip their API calls / login.
 *
 * Gated on the exact command as well as the flag so an accidental
 * `--current-branch` on an unrelated command (e.g. `config plan`, where the flag
 * is undefined but non-strict yargs still parses it) can't silently skip
 * auth/analytics. The probe is only `status` (the top-level alias) or
 * `config status` (`_ = ['config', 'status']`).
 */
export const isCurrentBranchProbe = (args: {
	_: (string | number)[];
	currentBranch?: boolean;
}): boolean =>
	args.currentBranch === true &&
	(args._[0] === "status" ||
		(args._[0] === "config" && args._[1] === "status"));

/**
 * `config init` only scaffolds a local `neon.ts` and installs npm packages — it
 * never calls the Neon API. Gated on the exact command path so the global auth
 * middleware and the single-project resolver can skip it (it runs with no API
 * client), mirroring {@link isCurrentBranchProbe}.
 *
 * `--from-branch` is the exception: it seeds the policy from a branch's live state, so it
 * needs both credentials and a resolved project. The raw argv is checked alongside the parsed
 * flag because this runs from middleware that executes before validation, where the parsed
 * value may not be populated yet (the same reason `analytics.ts` scans argv for
 * `--current-branch`).
 */
export const isConfigInit = (args: {
	_: (string | number)[];
	fromBranch?: boolean;
}): boolean =>
	args._[0] === "config" &&
	args._[1] === "init" &&
	args.fromBranch !== true &&
	!process.argv.includes("--from-branch");

/**
 * `config add` edits the local `neon.ts` and never calls the Neon API, so the global auth
 * middleware and the single-project resolver skip it, like {@link isConfigInit}. So does
 * `functions add`, which is `config add function` under another name.
 */
export const isConfigAdd = (args: { _: (string | number)[] }): boolean =>
	(args._[0] === "config" && args._[1] === "add") ||
	((args._[0] === "functions" || args._[0] === "function") &&
		args._[1] === "add");

export const isFunctionsTemplateCommand = (args: {
	_: (string | number)[];
}): boolean =>
	(args._[0] === "functions" || args._[0] === "function") &&
	(args._[1] === "new" || args._[1] === "templates");

/**
 * `neon profile …` manages credentials on disk and never calls the Neon API, so the global
 * auth middleware must skip it — mirroring {@link isConfigInit}.
 *
 * More than a nicety: without this, listing your profiles would launch a browser login, and
 * removing a broken profile would demand you sign into it first. Removing a profile whose
 * access has already lapsed is the main reason to remove one.
 */
export const isProfileCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "profile" || args._[0] === "profiles";

export const isClaimCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "claim" || args._[0] === "claimable";

/**
 * `neon api-keys …`, under either spelling. Exempts the group from context enrichment: how
 * far a credential reaches must come from an explicit flag, never from `.neon`.
 */
export const isApiKeysCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "api-keys" || args._[0] === "api-key";

export const isMcpCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "mcp";

/**
 * `neon git install/uninstall/status` only touch the local git hooks directory and `.neon`
 * — never the Neon API — so they must work (and never pop a browser login) without
 * credentials, the same reasoning as {@link isProfileCommand}. `sync` and `cleanup` are
 * excluded: both can reach the API (`sync` always delegates to `checkout`; `cleanup` does
 * too with `--prune-neon-branches`).
 */
export const isGitLocalCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "git" &&
	(args._[1] === "install" ||
		args._[1] === "uninstall" ||
		args._[1] === "status");

/** The env var the installed `post-checkout` hook sets before invoking `neon git sync`. */
const GIT_HOOK_ENV_FLAG = "NEON_GIT_HOOK";

/**
 * True only for a `neon git sync` invocation triggered by the installed `post-checkout`
 * hook, in a repo that has **not** itself run `neon git install` — the case that must never
 * touch the network (auth included). Checked before authentication runs at all, since
 * `core.hooksPath` can point at a directory shared by several repositories: the hook script
 * firing here does not by itself mean *this* repo opted in.
 *
 * The `.neon` read is deliberately **not** the usual walk-up resolution
 * ({@link currentContextFile}): a `post-checkout` hook always runs with `cwd` at the
 * repository's top level, and opt-in must be recorded by *this* repo's own `.neon` — an
 * ancestor directory's `.neon` (found by the walk-up, e.g. a parent monorepo folder that
 * happens to hold one for an unrelated project) must never authorize it.
 */
export const isUnfollowedGitHookSync = (
	args: { _: (string | number)[] },
	cwd: string = process.cwd(),
): boolean => {
	if (!(args._[0] === "git" && args._[1] === "sync")) return false;
	if (process.env[GIT_HOOK_ENV_FLAG] !== "1") return false;
	const context = readContextFile(resolve(cwd, CONTEXT_FILE));
	return context.git?.follow !== true;
};

export const isSkillsCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "skills" || args._[0] === "skill";

export const isPluginsCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "plugins" || args._[0] === "plugin";

export const isAskCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "ask";

/** Feedback is anonymous, so it must never read credentials or `.neon` context. */
export const isFeedbackCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "feedback";

/** Docs search calls public neon.com search, so it needs no credentials or `.neon` context. */
export const isDocsCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "docs";

/** Incidents read the public neonstatus.com API, so they need no credentials or `.neon` context. */
export const isIncidentsCommand = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "incidents";

/**
 * `inspect db --db-url` talks to Postgres with that URI. Skip only when the
 * parsed value is nonempty: empty `--db-url` still goes through project
 * resolution and needs an API client.
 */
export const isInspectDbUrl = (args: {
	_: (string | number)[];
	dbUrl?: string;
}): boolean =>
	(args._[0] === "inspect" || args._[0] === "inspection") &&
	typeof args.dbUrl === "string" &&
	args.dbUrl.length > 0;

const NEON_TARGET_FLAGS = new Set([
	"--project-id",
	"--projectId",
	"--branch",
	"--database",
	"--database-name",
	"--databaseName",
	"--role-name",
	"--roleName",
]);

/**
 * Raw argv is scanned because these flags are filled from `.neon` by
 * `enrichFromContext` before the handler runs, so parsed values cannot tell a typed
 * flag from a linked one.
 */
const argvNamesNeonTarget = (argv: readonly string[]): boolean =>
	argv.some((arg) => NEON_TARGET_FLAGS.has(arg.split("=", 1)[0] ?? ""));

/**
 * The Postgres URI `data-api gen-types` introspects directly, never calling the Neon API.
 * Precedence: a nonempty `--db-url`, then (only when no `--project-id`, `--branch`,
 * `--database` or `--role-name` was typed) `DATABASE_URL`. Otherwise undefined and the
 * branch is resolved through the API. `neon dev` and hooks inject `DATABASE_URL` into
 * child processes, so explicit Neon flags must win over it.
 */
export const genTypesDbUrl = (
	args: { dbUrl?: string },
	argv: readonly string[] = process.argv,
): string | undefined => {
	const flag = args.dbUrl?.trim();
	if (flag) {
		return flag;
	}
	if (argvNamesNeonTarget(argv)) {
		return undefined;
	}
	return process.env.DATABASE_URL?.trim() || undefined;
};

export const isGenTypesDbUrl = (args: {
	_: (string | number)[];
	dbUrl?: string;
}): boolean =>
	args._[0] === "data-api" &&
	args._[1] === "gen-types" &&
	genTypesDbUrl(args) !== undefined;

/** Raw argv is required because auth middleware runs before MCP flags are parsed. */
export const isMcpOauth = (args: { _: (string | number)[] }): boolean =>
	isMcpCommand(args) && argvEnablesMcpOauth(process.argv);

const OAUTH_FALSE = new Set(["false", "0", "no"]);

function argvEnablesMcpOauth(argv: readonly string[]): boolean {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--oauth=true" || arg === "--oauth=1") {
			return true;
		}
		if (arg === "--oauth=false" || arg === "--oauth=0") {
			continue;
		}
		if (arg === "--oauth") {
			const next = argv[i + 1];
			if (next !== undefined && OAUTH_FALSE.has(next.toLowerCase())) {
				continue;
			}
			return true;
		}
	}
	return false;
}

export const CONTEXT_FILE = ".neon";
const GITIGNORE_FILE = ".gitignore";

type ResolvePath = (...paths: string[]) => string;
type CanAccessFile = (file: string) => boolean;

const canAccessFile = (file: string): boolean => {
	try {
		accessSync(file);
		return true;
	} catch {
		return false;
	}
};

/**
 * Walk upward to find an existing `.neon` file.
 *
 * The walk keeps the established home and POSIX-root boundaries, then also
 * stops when resolving a parent makes no progress. That second guard handles
 * Windows drive and UNC-share roots, whose paths do not equal `normalize("/")`.
 */
export const walkContextFile = (
	cwd: string,
	root: string,
	home: string,
	resolvePath: ResolvePath,
	canAccess: CanAccessFile,
): string => {
	let currentDir = cwd;
	while (currentDir !== root && currentDir !== home) {
		const contextFile = resolvePath(currentDir, CONTEXT_FILE);
		if (canAccess(contextFile)) {
			return contextFile;
		}

		const parentDir = resolvePath(currentDir, "..");
		if (parentDir === currentDir) {
			break;
		}
		currentDir = parentDir;
	}

	return resolvePath(cwd, CONTEXT_FILE);
};

/**
 * Resolve the default `.neon` path for the current working directory.
 *
 * Walks UP from `cwd` looking ONLY for an already-existing `.neon` file so
 * commands run from a sub-directory of a linked project still pick up the
 * project's context. If no `.neon` is found, the path defaults to
 * `<cwd>/.neon`, which makes `neonctl link` and `neonctl set-context`
 * predictable: they always write the context file into the directory they
 * were invoked from.
 *
 * Historically the walk also considered `package.json` and `.git` as project
 * markers, but that led to surprising behaviour when running `link` from a
 * fresh sub-directory inside an unrelated repo (the new link would land in
 * the parent repo's root instead of the cwd).
 *
 * `cwd` is overridable so tests can exercise the walk-up without mutating
 * `process.cwd()` (which would race with other tests running in parallel).
 */
export const currentContextFile = (cwd: string = process.cwd()) =>
	walkContextFile(cwd, normalize("/"), homedir(), resolve, canAccessFile);

/** Config filenames the runtime loads (mirrors @neon/config's loader). */
export const NEON_CONFIG_FILENAMES = [
	"neon.ts",
	"neon.mts",
	"neon.js",
	"neon.mjs",
] as const;

export const neonConfigFilename = (dir: string): string | undefined =>
	NEON_CONFIG_FILENAMES.find((name) => existsSync(resolve(dir, name)));

/** An app nested in a linked folder, and the Neon config file that makes it one. */
export type NestedProject = { dir: string; configFile: string };

/**
 * The nearest directory from `cwd` up to, but not including, the directory holding
 * `contextFile` that has its own `package.json` and Neon config file: an app nested in a
 * linked folder, such as one `neon bootstrap` scaffolds there. `currentContextFile` passes
 * such an app and returns the parent's `.neon`. Requiring `package.json` keeps a client
 * module like `src/lib/neon.ts` from counting.
 */
export const nestedProjectRoot = (
	cwd: string,
	contextFile: string,
): NestedProject | undefined => {
	const linkedDir = dirname(resolve(cwd, contextFile));
	let dir = resolve(cwd);
	if (dir !== linkedDir && !dir.startsWith(linkedDir + sep)) {
		return undefined;
	}
	while (dir !== linkedDir) {
		const configFile = neonConfigFilename(dir);
		if (configFile && existsSync(resolve(dir, "package.json"))) {
			return { dir, configFile };
		}
		dir = resolve(dir, "..");
	}
	return undefined;
};

/** Whether `--context-file` was typed, as opposed to resolved by {@link currentContextFile}. */
export const contextFileFlagPassed = (
	argv: readonly string[] = process.argv,
): boolean =>
	argv.some(
		(arg) =>
			arg === "--context-file" ||
			arg.startsWith("--context-file=") ||
			arg === "--contextFile" ||
			arg.startsWith("--contextFile="),
	);

const displayPath = (cwd: string, path: string): string =>
	relative(cwd, path) || ".";

const appLabel = (cwd: string, app: NestedProject): string =>
	app.dir === resolve(cwd) ? "this directory" : displayPath(cwd, app.dir);

/**
 * Commands keep using a parent folder's `.neon` from inside a nested app, as they always
 * have, so an app that relies on that link does not switch projects. This says so, and
 * names the command that links the app on its own.
 */
export const nestedProjectWarning = (
	cwd: string,
	contextFile: string,
	app: NestedProject,
): string => {
	const label = appLabel(cwd, app);
	return `Using ${displayPath(cwd, resolve(cwd, contextFile))} from a parent folder, but ${label} has its own package.json and ${app.configFile}. Run \`${getCliName()} link\` in ${label} to link it on its own.`;
};

export const nestedProjectLinkNotice = (
	cwd: string,
	parentContextFile: string,
	app: NestedProject,
): string => {
	const parent = displayPath(cwd, resolve(cwd, parentContextFile));
	return `Linking ${appLabel(cwd, app)} on its own: it has its own package.json and ${app.configFile}. ${parent} in the parent folder stays as it is; pass --context-file ${parent} to relink that instead.`;
};

export const readContextFile = (file: string): Context => {
	try {
		return JSON.parse(readFileSync(file, "utf-8"));
	} catch {
		return {};
	}
};

/** Ranks below `.neon`, so a linked directory keeps its project when the variable is exported. */
const projectIdFromEnv = (): string | undefined => {
	const value = process.env.NEON_PROJECT_ID?.trim();
	return value ? value : undefined;
};

let projectIdTakenFromEnv: string | undefined;

/**
 * The project ID `enrichFromContext` took from NEON_PROJECT_ID, so an API refusal can name the
 * variable: a stale value exported for another tool shows up as a project the user never typed.
 */
export const envProjectId = (): string | undefined => projectIdTakenFromEnv;

export const enrichFromContext = (
	args: yargs.Arguments<{ contextFile: string }>,
) => {
	// `link` and the deprecated `set-context` manage the context file themselves
	// and must see the raw flags rather than values pre-filled from an existing
	// `.neon`, so skip enrichment for both.
	if (args._[0] === "link" || args._[0] === "set-context") {
		return;
	}
	// `init` forwards --project-id / --org-id / --branch only to `link`. Filling
	// them from `.neon` would make a linked rerun look like the user typed those
	// flags and force a relink. Init already reads `.neon` via isLinked().
	if (args._[0] === "init") {
		return;
	}
	// `api-keys` mints credentials, and how far a credential reaches must be something the
	// user typed — never something inherited from whichever project happens to be checked
	// out. Enriched here, `api-keys create --name ci` in a linked directory would quietly
	// produce a key scoped to that project instead of the account key it asked for.
	if (isApiKeysCommand(args)) {
		return;
	}
	// `profile create --mint` mints one too, and for the same reason must take its scope only
	// from what was typed: enriched here, running it inside a linked directory would quietly
	// produce a key scoped to that project rather than the account or organization asked for.
	// No `profile` subcommand has any use for a project or branch.
	if (isProfileCommand(args)) {
		return;
	}
	// MCP reads the linked project separately; enriching here would silently pin global installs.
	if (isMcpCommand(args)) {
		return;
	}
	if (isSkillsCommand(args) || isPluginsCommand(args)) {
		return;
	}
	if (
		isAskCommand(args) ||
		isFeedbackCommand(args) ||
		isDocsCommand(args) ||
		isIncidentsCommand(args)
	) {
		return;
	}
	// Claim commands bypass enrichment so `claim list` never targets the current directory.
	if (isClaimCommand(args)) {
		return;
	}
	const context = readContextFile(args.contextFile);
	if (context.projectId && !contextFileFlagPassed()) {
		const cwd = process.cwd();
		const app = nestedProjectRoot(cwd, args.contextFile);
		if (app) {
			log.warning(nestedProjectWarning(cwd, args.contextFile, app));
		}
	}
	if (!args.orgId) {
		args.orgId = contextOrgId(context, args.projectId);
	}
	if (!args.projectId) {
		// An organization from `--org-id` or an org-only `.neon` keeps auto-detecting that
		// organization's only project rather than being overridden by a variable exported for
		// some other project.
		projectIdTakenFromEnv =
			context.projectId || args.orgId ? undefined : projectIdFromEnv();
		args.projectId = context.projectId ?? projectIdTakenFromEnv;
	}
	if (
		!args.branch &&
		!(namesBranchInIdOrName(args) && (args.id || args.name)) &&
		context.projectId === args.projectId
	) {
		args.branch = contextBranch(context);
	}
};

/**
 * Commands whose `id` / `name` argument is the branch itself (`branches get <id|name>`,
 * `branches create --name`, `checkout [id|name]`), so the pinned branch must not be filled in.
 * Everywhere else `--name` names the database, role, trigger, or snapshot being created.
 */
const namesBranchInIdOrName = (args: { _: (string | number)[] }): boolean =>
	args._[0] === "branches" ||
	args._[0] === "branch" ||
	args._[0] === "checkout";

export const updateContextFile = (file: string, context: Context) => {
	writeFileSync(file, JSON.stringify(context, null, 2));
};

/**
 * Shared primitive used by `link`, the deprecated `set-context`, and `checkout`
 * to persist context. Mirrors the destructive write semantics of
 * `updateContextFile` — any field not present in `context` is dropped from the
 * file.
 *
 * `.gitignore` scaffolding only happens when the context file is being
 * *created* (it didn't exist before this write). On updates to an existing
 * `.neon` we never touch `.gitignore`, so a user who deliberately un-ignored
 * the file (e.g. to commit shared context) won't have the entry re-added on
 * every subsequent command.
 *
 * The {@link Context.git} block is additionally **preserved** when the caller doesn't
 * provide one, so a plain `link` / `set-context` / `checkout` never wipes the git → Neon
 * mapping a user (or `neon git sync`) built up. Pass an explicit `git` to replace it.
 *
 * That preservation is skipped when `context.projectId` differs from the file's existing
 * `projectId`: the mapping's Neon branch **names** are only meaningful within the project
 * they were recorded against, and carrying them into a different project could point
 * `neon git cleanup --prune-neon-branches` at a same-named branch that was never actually
 * mapped there.
 */
export const applyContext = (file: string, context: Context) => {
	const isNewFile = !existsSync(file);
	const existing = isNewFile ? {} : readContextFile(file);
	const projectChanged =
		existing.projectId !== undefined &&
		context.projectId !== existing.projectId;
	const merged: Context =
		context.git === undefined &&
		existing.git !== undefined &&
		!projectChanged
			? { ...context, git: existing.git }
			: context;
	updateContextFile(file, merged);
	if (isNewFile) {
		ensureGitignored(file);
	}
};

/** Look up the Neon branch a git branch maps to in the persisted `.neon` context. */
export const gitBranchMapping = (
	context: Context,
	gitBranch: string,
): string | undefined => context.git?.map?.[gitBranch];

/** The full git → Neon mapping from the context (a copy; empty when unset). */
export const gitBranchMap = (context: Context): Record<string, string> => ({
	...context.git?.map,
});

/** Replace the git → Neon mapping in `.neon`, preserving `git.follow` and the rest. */
export const setGitBranchMap = (
	file: string,
	map: Record<string, string>,
): void => {
	const context = readContextFile(file);
	applyContext(file, { ...context, git: { ...context.git, map } });
};

/**
 * Record a git branch -> Neon branch mapping in `.neon`, merging into any existing map and
 * preserving the rest of the context. Passes an explicit `git` so {@link applyContext}
 * replaces (rather than just preserves) the block with the new entry folded in.
 */
export const setGitBranchMapping = (
	file: string,
	gitBranch: string,
	neonBranch: string,
): void => {
	const context = readContextFile(file);
	const git: GitContextConfig = {
		...context.git,
		map: { ...context.git?.map, [gitBranch]: neonBranch },
	};
	applyContext(file, { ...context, git });
};

/** Set the `git.follow` flag (whether the post-checkout hook drives `neon git sync`). */
export const setGitFollow = (file: string, follow: boolean): void => {
	const context = readContextFile(file);
	applyContext(file, {
		...context,
		git: { ...context.git, follow },
	});
};

/**
 * A fully-resolved project context: the org and project are always known, the
 * branch optionally so (pin one later with `neonctl checkout`).
 */
export type ResolvedContext = {
	orgId: string;
	projectId: string;
	/** Branch name (preferred) or id. Optional. */
	branch?: string;
};

/**
 * Low-level writer for callers that already hold the resolved identifiers and
 * just need to record them — e.g. `init` or `projects create`, which create a
 * project and want to link it without the resolution, verification, prompting,
 * or env-pull that `link` performs.
 *
 * Unlike the loose {@link applyContext}, this enforces at the type level that
 * `orgId` and `projectId` are present, so the `.neon` file never ends up with a
 * dangling project that has no org. The branch stays optional. It writes through
 * {@link applyContext}, so the same `.gitignore` scaffolding applies.
 */
export const setContext = (file: string, context: ResolvedContext) => {
	applyContext(file, {
		orgId: context.orgId,
		projectId: context.projectId,
		branch: context.branch,
	});
};

/**
 * Make sure the `.gitignore` next to `file` covers the file's basename — used for the `.neon`
 * context file and for a `.env` we create (both carry credentials that must not be committed).
 * Creates the `.gitignore` if it doesn't exist, otherwise appends the entry only when nothing
 * there already covers it: an exact line, or a basename glob such as `.env*` / `*.local`
 * (see {@link gitignoreCovers}), so a repo that already ignores env files doesn't collect a
 * redundant line per pull. With `coveredFrom`, a covering `.gitignore` in any directory up to
 * it counts too.
 *
 * Best-effort: a failure here (e.g. read-only filesystem) is logged at debug
 * level and swallowed; persisting the context file is the primary goal and
 * must not be blocked by a `.gitignore` write error.
 */
export const ensureGitignored = (file: string, coveredFrom?: string): void => {
	ensureGitignoreEntry(file, basenameOf(file), coveredFrom);
};

/**
 * Whether a `.gitignore` in a directory above `path`'s, up to and including `top`, already
 * covers `entry`. A slash-free pattern applies at every depth below its `.gitignore`, so a
 * monorepo root that ignores `.env*.local` covers each app's file. An anchored (`/.env`) or
 * directory-only (`.env/`) line there does not reach a file in a subdirectory.
 */
const ancestorIgnores = (path: string, entry: string, top: string): boolean => {
	let dir = dirname(path);
	while (dir !== top && dir !== dirname(dir)) {
		dir = dirname(dir);
		const gitignorePath = resolve(dir, GITIGNORE_FILE);
		if (!existsSync(gitignorePath)) continue;
		const covered = readFileSync(gitignorePath, "utf-8")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.some(
				(line) =>
					!line.startsWith("/") &&
					!line.endsWith("/") &&
					gitignoreCovers(line, entry),
			);
		if (covered) return true;
	}
	return false;
};

/**
 * Make sure a directory is ignored by the `.gitignore` in its parent. The written entry keeps
 * the conventional trailing slash, while coverage checks also recognize an existing entry
 * without one.
 */
export const ensureDirectoryGitignored = (directory: string): void => {
	const normalized = directory.replace(/[\\/]+$/, "");
	ensureGitignoreEntry(directory, `${basenameOf(normalized)}/`);
};

const ensureGitignoreEntry = (
	path: string,
	entry: string,
	coveredFrom?: string,
): void => {
	try {
		const dir = dirname(path);
		const gitignorePath = resolve(dir, GITIGNORE_FILE);
		const coveredEntry = entry.replace(/\/$/, "");
		if (
			coveredFrom !== undefined &&
			ancestorIgnores(path, coveredEntry, coveredFrom)
		) {
			return;
		}

		if (!existsSync(gitignorePath)) {
			writeFileSync(gitignorePath, `${entry}\n`);
			return;
		}

		const current = readFileSync(gitignorePath, "utf-8");
		if (hasGitignoreEntry(current, coveredEntry)) {
			return;
		}

		const needsLeadingNewline =
			current.length > 0 && !current.endsWith("\n");
		const addition = `${needsLeadingNewline ? "\n" : ""}${entry}\n`;
		writeFileSync(gitignorePath, current + addition);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log.debug("Failed to update .gitignore next to %s: %s", path, message);
	}
};

const basenameOf = (file: string): string => {
	const parts = file.split(/[\\/]/);
	return parts[parts.length - 1] || CONTEXT_FILE;
};

const hasGitignoreEntry = (content: string, entry: string): boolean => {
	return content
		.split(/\r?\n/)
		.some((line) => gitignoreCovers(line.trim(), entry));
};

/**
 * Whether a single `.gitignore` line already ignores `entry` (a bare basename like `.neon` or
 * `.env.local`).
 *
 * Deliberately narrow: an exact match, or a glob **without a path separator** — the
 * `.env*` / `*.local` / `.env.?` shapes that repos actually use for env files — matched
 * against the whole basename. Everything else returns false, which at worst appends an entry
 * git already covers (harmless) rather than skipping one it doesn't (a committed credential).
 * That's why path-scoped patterns (`config/.env`), negations (`!.env.local`), character
 * classes, and comments are all treated as "does not cover".
 */
const gitignoreCovers = (line: string, entry: string): boolean => {
	if (line === "" || line.startsWith("#") || line.startsWith("!")) {
		return false;
	}
	// A trailing slash marks a directory-only pattern; the leading one anchors to the
	// .gitignore's own directory, which is exactly where `entry` lives.
	const pattern = line.replace(/\/$/, "").replace(/^\//, "");
	if (pattern === entry) return true;
	if (pattern.includes("/") || pattern.includes("[")) return false;
	if (!pattern.includes("*") && !pattern.includes("?")) return false;
	return globToRegExp(pattern).test(entry);
};

/** Compile a separator-free `.gitignore` glob (`*` / `?` only) into an anchored RegExp. */
const globToRegExp = (pattern: string): RegExp => {
	const source = pattern
		.replace(/[.+^${}()|\\]/g, "\\$&")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]");
	return new RegExp(`^${source}$`);
};
