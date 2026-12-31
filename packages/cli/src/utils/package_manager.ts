/**
 * Package manager detection and install helpers for the Neon CLI.
 *
 * Every command that shells out to install dependencies should go through here
 * rather than reading `npm_config_user_agent` or lockfiles on its own.
 *
 * **`detect*` may return undefined, `resolve*` never does**, and `inferPackageManager` is the
 * composed detector for callers that can prompt rather than guess.
 *
 * - {@link detectProjectPackageManager} — lockfile walk from `cwd` up to the repo root; the
 *   project's pin or pnpm layout, then PATH, breaks the tie when one directory has lockfiles
 *   from several managers
 * - {@link detectInvokingPackageManager} — the tool that launched us (`npx`, `pnpm dlx`, …)
 * - {@link inferPackageManager} — project, then invocation, or nothing (when there is
 *   something to ask the user, an unanswerable guess is worse than a prompt)
 * - {@link resolvePackageManager} — project lockfile, then invocation, then PATH, then npm
 *   (installing into an existing project directory)
 * - {@link resolveInvokingPackageManager} — invocation, then PATH, then npm (global installs,
 *   or when the target directory has no lockfile yet, e.g. a fresh scaffold)
 * - {@link installArgs} — argv to install into a project; {@link globalInstallCommand} —
 *   command and argv to install a CLI globally, or undefined when nothing here can
 * - {@link formatInstallCommand} — shell-ready `pnpm install` / `npm add …` for agents and hints
 * - {@link formatExecCommand} — shell-ready `pnpm exec drizzle-kit …` for a binary the project
 *   already depends on, plus {@link MISSING_BINARY_HINT} for the step that carries it
 *
 * Never re-derive any of this at a call site: a second detector is a second answer, and the
 * two disagree exactly where it hurts — an agent told to run `npm install` in a pnpm project.
 * That includes spelling an install command by hand. Every install string the CLI prints,
 * emits as agent JSON, or hands to {@link runCommand} comes from the formatters here.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import which from "which";
import { log } from "../log.js";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

// npm first so it's the default/preselected choice; the rest follow in rough
// popularity order.
const PACKAGE_MANAGERS: readonly PackageManager[] = [
	"npm",
	"pnpm",
	"yarn",
	"bun",
];

/**
 * Lockfiles, and the package manager each one belongs to. npm is last on
 * purpose: a repo with both a pnpm lockfile and a leftover `package-lock.json`
 * (which running npm in a pnpm repo leaves behind) is a pnpm repo, unless pnpm
 * is not installed and nothing binds the repo to it.
 */
const LOCKFILES: ReadonlyArray<readonly [file: string, pm: PackageManager]> = [
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	// bun 1.2+ writes the text `bun.lock`; older versions the binary `bun.lockb`.
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
	["package-lock.json", "npm"],
	["npm-shrinkwrap.json", "npm"],
];

export const LOCKFILE_NAMES = LOCKFILES.map(([file]) => file);

/** The `packageManager` of the package.json in `dir`. */
export const pinnedPackageManager = (
	dir: string,
): PackageManager | undefined => {
	const pinned = readManifest(dir)?.packageManager;
	if (typeof pinned !== "string") return undefined;
	const name = pinned.split("@")[0];
	return PACKAGE_MANAGERS.find((candidate) => candidate === name);
};

/**
 * The package manager `dir` is already bound to: its `packageManager` pin, or pnpm for a
 * pnpm workspace or a `node_modules` in pnpm's layout, which npm must never run against.
 */
const boundPackageManager = (dir: string): PackageManager | undefined => {
	const pinned = pinnedPackageManager(dir);
	if (pinned !== undefined) return pinned;
	return existsSync(join(dir, "pnpm-workspace.yaml")) ||
		existsSync(join(dir, "node_modules", ".pnpm"))
		? "pnpm"
		: undefined;
};

/**
 * The package manager behind `dir`'s lockfiles. Lockfiles from several managers are common
 * in app-builder exports (`bun.lockb` beside `package-lock.json`), which are then installed
 * with whichever one the machine has, so the first one on PATH wins unless the project is
 * bound to one. With none of them installed, the first stays the answer and the install
 * fails naming it.
 */
const lockfileIn = (dir: string): PackageManager | undefined => {
	const candidates = [
		...new Set(
			LOCKFILES.filter(([file]) => existsSync(join(dir, file))).map(
				([, pm]) => pm,
			),
		),
	];
	if (candidates.length <= 1) return candidates[0];
	const bound = boundPackageManager(dir);
	if (bound !== undefined && candidates.includes(bound)) return bound;
	return (
		candidates.find((pm) => which.sync(pm, { nothrow: true }) !== null) ??
		candidates[0]
	);
};

/** `.git` is a file rather than a directory in a worktree or a submodule. */
const isRepoRoot = (dir: string): boolean => existsSync(join(dir, ".git"));

/**
 * The repository `dir` belongs to, or undefined when it belongs to none.
 */
const repoRoot = (dir: string): string | undefined => {
	let current = dir;
	for (;;) {
		if (isRepoRoot(current)) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
};

/**
 * The physical path, so the walk climbs real parents.
 *
 * `dirname` is lexical: given a symlink to `repo/packages/app`, its parent is
 * the symlink's directory, not `repo/packages` — so the walk would leave the
 * repository immediately and never see the root lockfile.
 *
 * A path that doesn't exist yet is fine and keeps its lexical form: `bootstrap`
 * resolves a target directory before creating it. Anything else — a permission
 * error, a symlink loop, a path component that is not a directory — is a broken
 * input rather than a missing one, and silently falling back to the lexical path
 * would pick a package manager off the wrong tree.
 */
const physicalPath = (dir: string): string => {
	try {
		return realpathSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return dir;
		throw new Error(
			`Could not resolve ${dir} while detecting the package manager: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
};

/**
 * The package manager the project at `cwd` uses, from its lockfile.
 *
 * The repository is the search boundary, and it is located *first*. Inside one,
 * the walk climbs from `cwd` to the repo root, because in a monorepo the
 * lockfile sits at the root while we install into a package. Outside any
 * repository — a directory `bootstrap` is about to scaffold into, which has no
 * `.git` until a later step — only `cwd` itself is read.
 *
 * Locating the boundary first is what makes that second case safe. Climbing and
 * checking as it went, a fresh scaffold under `~` would inherit a stray
 * `~/package-lock.json` and install with npm on the strength of a lockfile
 * belonging to nothing.
 */
export const detectProjectPackageManager = (
	cwd: string,
): PackageManager | undefined => {
	const start = physicalPath(cwd);
	const root = repoRoot(start);
	if (root === undefined) return lockfileIn(start);

	let dir = start;
	for (;;) {
		const found = lockfileIn(dir);
		if (found) return found;
		if (dir === root) return undefined;
		dir = dirname(dir);
	}
};

/**
 * The package manager the CLI was invoked through, read from the
 * `npm_config_user_agent` npm sets for `npm exec`/`npx`, `pnpm dlx`, `yarn
 * dlx`, and `bunx` (so `pnpm dlx neonctl …` installs with pnpm). Returns
 * undefined when there's nothing to infer from — e.g. a globally-installed
 * `neon`/`neonctl` — so the caller can ask (or fall back) instead of silently
 * assuming npm.
 */
export const detectInvokingPackageManager = (): PackageManager | undefined => {
	const ua = process.env.npm_config_user_agent ?? "";
	if (ua.startsWith("pnpm")) return "pnpm";
	if (ua.startsWith("yarn")) return "yarn";
	if (ua.startsWith("bun")) return "bun";
	if (ua.startsWith("npm")) return "npm";
	return undefined;
};

/** The package managers actually on PATH, in {@link PACKAGE_MANAGERS} order. */
export const installedPackageManagers = (): PackageManager[] =>
	PACKAGE_MANAGERS.filter((pm) => which.sync(pm, { nothrow: true }) !== null);

/**
 * What can actually be inferred about the project at `cwd`: its lockfile, else
 * the tool the CLI was invoked through, else nothing.
 *
 * Returns undefined rather than guessing, so an interactive caller can prompt.
 * {@link resolvePackageManager} is the same chain with the unaskable fallbacks
 * appended — use this one only where there is a user to ask.
 */
export const inferPackageManager = (cwd: string): PackageManager | undefined =>
	detectProjectPackageManager(cwd) ?? detectInvokingPackageManager();

/**
 * Pick a package manager without prompting: the one the project at `cwd` uses,
 * else the one the CLI was invoked through, else the first one installed, else
 * npm. Used by non-interactive flows (e.g. `config init`) where there's no
 * scaffold prompt to hang a picker off.
 *
 * The project wins over the invocation on purpose. `npx neon …` inside a pnpm
 * repo should still install with pnpm — which tool launched us says nothing
 * about which one owns that project's `node_modules`, and running npm against
 * pnpm's symlinked tree is what this ordering exists to prevent.
 */
export const resolvePackageManager = (cwd: string): PackageManager =>
	inferPackageManager(cwd) ?? installedPackageManagers()[0] ?? "npm";

/**
 * Pick a package manager when there is no project lockfile to read — global
 * installs, or scaffolding into a directory that does not exist yet. Same chain
 * as {@link resolvePackageManager} minus the lockfile walk.
 */
export const resolveInvokingPackageManager = (): PackageManager =>
	detectInvokingPackageManager() ?? installedPackageManagers()[0] ?? "npm";

export type CliInstallMethod = "homebrew" | "bun" | "pnpm" | "npm";

/** How the CLI file at `path` was installed globally, or undefined when it can't be told. */
export const detectCliInstallMethod = (
	path: string,
): CliInstallMethod | undefined => {
	const normalized = path.replace(/\\/g, "/").toLowerCase();

	if (normalized.includes("/cellar/neonctl/")) return "homebrew";
	if (normalized.includes("/.bun/install/global/node_modules/neon/")) {
		return "bun";
	}
	if (
		normalized.includes("/pnpm/global/") &&
		normalized.includes("/.pnpm/neon@") &&
		normalized.includes("/node_modules/neon/")
	) {
		return "pnpm";
	}
	if (
		normalized.includes("/lib/node_modules/neon/") ||
		normalized.includes("/npm/node_modules/neon/")
	) {
		return "npm";
	}

	return undefined;
};

const CLI_UPGRADE_COMMANDS: Record<CliInstallMethod, string> = {
	homebrew: "brew upgrade neonctl",
	bun: "bun i -g neon@latest",
	pnpm: "pnpm i -g neon@latest",
	npm: "npm i -g neon@latest",
};

export const recommendedCliUpgradeCommand = (
	modulePath: string,
): string | undefined => {
	const method = detectCliInstallMethod(modulePath);
	return method === undefined ? undefined : CLI_UPGRADE_COMMANDS[method];
};

/**
 * Where an added package lands in `package.json`. `dir` is the directory it is
 * added to; pass it whenever that can be a monorepo root.
 *
 * `acceptPeerConflicts` adds npm's `--force`, which lets npm add packages to a tree
 * that already has a peer dependency conflict (`ERESOLVE`). The other managers read
 * `--force` as "refetch and reinstall everything", so they get nothing.
 */
export type AddOptions = {
	dev?: boolean;
	exact?: boolean;
	dir?: string;
	acceptPeerConflicts?: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const readManifest = (dir: string): Record<string, unknown> | undefined => {
	try {
		const manifest: unknown = JSON.parse(
			readFileSync(join(dir, "package.json"), "utf8"),
		);
		return isRecord(manifest) ? manifest : undefined;
	} catch {
		return undefined;
	}
};

/**
 * Whether the Yarn workspace root at `dir` uses Yarn Classic, read from its
 * `packageManager` pin or its `yarn.lock` format. Running `yarn --version`
 * would answer too, but in a project directory that executes whatever its
 * `.yarnrc` `yarn-path` names, even on the print-only `--no-install` path.
 */
const usesYarnClassic = (
	dir: string,
	manifest: Record<string, unknown>,
): boolean => {
	const pinned = manifest.packageManager;
	if (typeof pinned === "string" && pinned.startsWith("yarn@")) {
		return pinned.startsWith("yarn@1.");
	}
	try {
		return readFileSync(join(dir, "yarn.lock"), "utf8").includes(
			"# yarn lockfile v1",
		);
	} catch {
		return false;
	}
};

/**
 * The flag that lets `pm` add to the workspace root at `dir`, or nothing when
 * `dir` is not one. pnpm 9 and early pnpm 10 (ERR_PNPM_ADDING_TO_ROOT) and
 * Yarn Classic refuse to add there without it; Yarn Berry has no such flag.
 */
const workspaceRootFlag = (pm: PackageManager, dir: string): string[] => {
	if (pm === "pnpm") {
		return existsSync(join(dir, "pnpm-workspace.yaml")) ? ["-w"] : [];
	}
	if (pm !== "yarn") return [];
	const manifest = readManifest(dir);
	return manifest?.workspaces !== undefined && usesYarnClassic(dir, manifest)
		? ["-W"]
		: [];
};

/**
 * The argv for an install with `pm`: every dependency in the manifest when
 * `packages` is empty, otherwise those packages added to it. npm spells the add
 * verb `install`; pnpm/yarn/bun use `add`. All four spell the whole-manifest
 * install `install`.
 *
 * The one argv builder — pass its result to {@link runCommand}, or use
 * {@link formatInstallCommand} for a string. Nothing else assembles these words.
 */
export const installArgs = (
	pm: PackageManager,
	packages?: string[],
	options?: AddOptions,
): string[] =>
	packages?.length
		? [
				pm === "npm" ? "install" : "add",
				...(options?.dir === undefined
					? []
					: workspaceRootFlag(pm, options.dir)),
				...(options?.acceptPeerConflicts && pm === "npm"
					? ["--force"]
					: []),
				// All four accept -D for devDependencies, bun included.
				...(options?.dev ? ["-D"] : []),
				...(options?.exact ? ["-E"] : []),
				...packages,
			]
		: ["install"];

/**
 * yarn's major version, or undefined when it can't be read. Only consulted on
 * the global-install path, which already spawns.
 */
const yarnMajor = (): number | undefined => {
	const result = spawnSync("yarn", ["--version"], {
		encoding: "utf8",
		timeout: 5000,
		// yarn ships as a .cmd shim on Windows, which needs a shell.
		shell: process.platform === "win32",
	});
	const major = result.stdout?.trim().match(/^(\d+)\./);
	return major ? Number(major[1]) : undefined;
};

/** The managers that can install a global CLI at all — yarn Berry cannot. */
const GLOBAL_CAPABLE: readonly PackageManager[] = ["npm", "pnpm", "bun"];

/**
 * The argv that installs `pkg` globally — a standalone CLI, not a project
 * dependency — or undefined when this machine has no way to do it.
 *
 * Yarn Berry removed global installs with no replacement, so `yarn global add`
 * works on Classic only and Berry answers "Unknown command". Berry falls back to
 * whichever global-capable manager is actually on PATH, which is normally npm.
 *
 * Substituting a manager is safe *here* and nowhere else in this module: a
 * global install has no project dependency tree to be wrong about, which is the
 * whole reason the project's manager must win for {@link installArgs}. What is
 * not safe is naming a command that cannot run — npm ships with Node but is
 * packaged separately on some Linux distributions, so returning `npm install -g`
 * unchecked would hand a Berry user a command their machine does not have. The
 * caller decides what to say when there is nothing to return.
 */
export const globalInstallCommand = (
	pm: PackageManager,
	pkg: string,
): { command: string; args: string[] } | undefined => {
	// Running `yarn --version` at all proves yarn is on PATH.
	if (pm === "yarn" && yarnMajor() === 1)
		return { command: "yarn", args: ["global", "add", pkg] };
	return globalInstallWithoutYarn(pm, pkg);
};

/** {@link globalInstallCommand} without Yarn Classic, so it never runs yarn. */
const globalInstallWithoutYarn = (
	pm: PackageManager,
	pkg: string,
): { command: string; args: string[] } | undefined => {
	// Every branch checks PATH, not just the yarn fallback: `pm` can be the
	// `?? "npm"` default from resolveInvokingPackageManager, which is a guess
	// about a machine nobody has looked at yet.
	const installed = installedPackageManagers();
	const usable =
		pm !== "yarn" && installed.includes(pm)
			? pm
			: installed.find((candidate) => GLOBAL_CAPABLE.includes(candidate));
	if (!usable) return undefined;

	return usable === "npm"
		? { command: "npm", args: ["install", "-g", pkg] }
		: { command: usable, args: ["add", "-g", pkg] };
};

/**
 * The error for `npx` missing from PATH while `command` needs it to run `tool`.
 *
 * Node.js is running this CLI, so what is missing is npm, which provides npx.
 * Node.js managed by pnpm, or packaged by a Linux distribution, can come
 * without it. Keep "needs npx (Node.js)": `errors.ts` classifies it as
 * NPX_NOT_FOUND, and the skills and plugins commands print it without a retry
 * line. Never asks yarn for its version: in a project directory that runs the
 * project's `.yarnrc` `yarn-path`.
 */
export const missingNpxMessage = (command: string, tool: string): string => {
	const install = globalInstallWithoutYarn(
		resolveInvokingPackageManager(),
		"npm",
	);
	const fix = install
		? `Install npm, which provides npx, with \`${install.command} ${install.args.join(" ")}\``
		: "Install npm, which provides npx (it comes with Node.js from nodejs.org)";
	return `${command} needs npx (Node.js) to run the ${tool}, but npx is not on PATH. ${fix}, then retry.`;
};

/**
 * What to do after an install with `pm` failed because `pm` is not on PATH, or undefined
 * when it is on PATH. Checked with `which` rather than read off the spawn error: on Windows
 * the spawn goes through cmd.exe, which exits non-zero instead of raising ENOENT.
 *
 * Yarn gets no install command: `npm install -g yarn` is Yarn Classic, which a Berry
 * project's lockfile does not work with.
 */
export const missingPackageManagerHint = (
	pm: PackageManager,
): string | undefined => {
	if (installedPackageManagers().includes(pm)) return undefined;
	const install =
		pm === "yarn" ? undefined : globalInstallWithoutYarn("npm", pm);
	const fix =
		pm === "npm"
			? "Otherwise install Node.js from nodejs.org, which comes with npm."
			: install
				? `Otherwise install it with \`${install.command} ${install.args.join(" ")}\`.`
				: `Otherwise install ${pm}.`;
	return `${pm} is not on PATH. If ${pm} is installed, add its directory to PATH in the shell that runs this command: installers often add it only in ~/.zshrc or ~/.bashrc, which non-interactive shells skip. ${fix}`;
};

/**
 * A shell-ready line that runs `binary` out of the project's own
 * `node_modules/.bin`.
 *
 * Every form here is local-only, which is the point: bare `npx` and `bunx` fall
 * back to downloading a package that isn't installed, so a skipped install step
 * would migrate someone's database with an unpinned tool fetched mid-run instead
 * of failing. `npx --no` refuses with "canceled due to missing packages", and
 * `bun run` with "Script not found".
 *
 * `pnpm exec` and `yarn run` are already local-only — `dlx` is the fetching
 * counterpart in both. Use those deliberately, not these, to run something the
 * project does not depend on.
 *
 * `yarn run` over `yarn exec`, which is documented for Berry but not Classic.
 * Like `bun run`, it prefers a package.json script of the same name, so a script
 * called `prisma` would shadow the binary.
 */
export const formatExecCommand = (
	pm: PackageManager,
	binary: string,
	args: string[] = [],
): string => {
	const runner = {
		npm: "npx --no",
		pnpm: "pnpm exec",
		yarn: "yarn run",
		bun: "bun run",
	}[pm];
	return [runner, binary, ...args].join(" ");
};

/**
 * Belongs in the description of any agent step whose command came from
 * {@link formatExecCommand}.
 *
 * npm's own refusal reads "npx canceled due to missing packages and no YES
 * option", which hands the reader the exact flag that defeats the protection —
 * and the same payload contains `npx -y` elsewhere, so `-y` looks like the house
 * style. Without this, an agent that hits the guard plausibly retries with `-y`
 * and runs an unpinned migration tool against the user's database.
 *
 * Worded against the outcome rather than a message, because the four managers
 * word it differently ("canceled due to missing packages", "Command not found",
 * "Script not found"), and against "install the dependencies" rather than "the
 * step above", because the `--apply` and connected getting-started payloads
 * carry no install step for it to point at.
 */
export const MISSING_BINARY_HINT =
	"If this fails because the tool is not installed, install the project's dependencies — re-running the install step above if this payload has one — then retry this step. Do not add -y, and do not swap the runner for a fetching one (`npx` without `--no`, `pnpm dlx`, `yarn dlx`, `bunx`): those download an unpinned copy of the tool and run it against the user's database.";

/**
 * Belongs in the description of any agent step whose command came from
 * {@link formatInstallCommand}. The command already names the project's package
 * manager, and an agent normalising it to npm is the bug this module exists to
 * prevent.
 */
export const DO_NOT_SUBSTITUTE_HINT =
	"Run this step's `command` exactly as written — it already uses this project's package manager. Do not rewrite it to npm or any other manager.";

/**
 * A shell-ready install line for agents and "next steps" hints — e.g.
 * `pnpm add @neon/config @neon/env`, or `pnpm install` with no packages.
 * All four managers spell the whole-manifest install `install`.
 */
export const formatInstallCommand = (
	pm: PackageManager,
	packages?: string[],
	options?: AddOptions,
): string => `${pm} ${installArgs(pm, packages, options).join(" ")}`;

/** The command for a script of the project in `dir`, such as `npm run setup`, when it has that script. */
export const formatScriptCommand = (
	pm: PackageManager,
	dir: string,
	script: string,
): string | undefined => {
	const scripts = readManifest(dir)?.scripts;
	return isRecord(scripts) && typeof scripts[script] === "string"
		? `${pm} run ${script}`
		: undefined;
};

export const dependsOn = (dir: string, name: string): boolean =>
	declaredRange(dir, name) !== undefined;

/** package.json fields a dependency can be declared in. */
export const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
] as const;

/** Where a package manager that runs in `dir` installs to: the nearest package.json at or above. */
export const manifestDir = (dir: string): string => {
	if (existsSync(join(dir, "package.json"))) return dir;
	const parent = dirname(dir);
	return parent === dir ? dir : manifestDir(parent);
};

/** What `dir` declares for a package, such as `^1.2.0`. */
export const declaredRange = (
	dir: string,
	name: string,
): string | undefined => {
	const manifest = readManifest(dir);
	for (const field of DEPENDENCY_FIELDS) {
		const section = manifest?.[field];
		const range = isRecord(section) ? section[name] : undefined;
		if (range !== undefined) return String(range);
	}
	return undefined;
};

/** The version in the nearest `node_modules` at or above `dir`. */
export const installedVersion = (
	dir: string,
	name: string,
): string | undefined => {
	const version = readManifest(join(dir, "node_modules", name))?.version;
	if (typeof version === "string") return version;
	const parent = dirname(dir);
	return parent === dir ? undefined : installedVersion(parent, name);
};

/** The `name@version` pins whose package `dir` does not declare in any version. */
export const undeclaredPackages = (
	dir: string,
	pins: readonly string[],
): string[] => pins.filter((pin) => !dependsOn(dir, splitPin(pin).name));

export const splitPin = (pin: string) => {
	const at = pin.lastIndexOf("@");
	return { name: pin.slice(0, at), pinned: pin.slice(at + 1) };
};

export const commandEnv = (
	overlay: NodeJS.ProcessEnv | undefined,
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
	const child = { ...base };
	for (const key of Object.keys(child)) {
		if (key.toUpperCase() === "NEON_API_KEY") {
			delete child[key];
		}
	}
	return overlay ? { ...child, ...overlay } : child;
};

/**
 * Run a command inheriting our stdio so the user sees install / link output
 * live and can answer any prompts the child raises. Resolves to whether it
 * exited cleanly; a non-zero exit is reported but never throws — the caller
 * decides whether to treat it as fatal.
 */
export const runCommand = (
	cmd: string,
	args: string[],
	cwd: string,
	/**
	 * Extra environment for the child. Anything secret belongs here rather than in `args`:
	 * arguments are visible to any process that can list processes, and both handlers below
	 * print the full argument list when the command fails.
	 */
	env?: NodeJS.ProcessEnv,
): Promise<boolean> =>
	runCommandWithDetail(cmd, args, cwd, env).then((result) => result.ok);

export type CommandResult =
	| { ok: true }
	/** `detail` is a code such as `ENOENT`, `ERESOLVE`, or `exit code 1`. */
	| { ok: false; detail: string };

const OUTPUT_TAIL_CHARS = 64 * 1024;

// Only codes from these lists are reported, read from the start of the package manager's own
// error line: a lifecycle script or a path can print anything else. Yarn is left out, since its
// `YN####` records do not say which one is the failure.
const NPM_ERROR_CODES = new Set([
	"CERT_HAS_EXPIRED",
	"E401",
	"E403",
	"E404",
	"E500",
	"E502",
	"E503",
	"EACCES",
	"EAI_AGAIN",
	"EBADENGINE",
	"EBADPLATFORM",
	"ECONNREFUSED",
	"ECONNRESET",
	"EEXIST",
	"EINTEGRITY",
	"EJSONPARSE",
	"ENOENT",
	"ENOSPC",
	"ENOTEMPTY",
	"ENOTFOUND",
	"ENOTSUP",
	"ENOWORKSPACES",
	"EOVERRIDE",
	"EPERM",
	"ERESOLVE",
	"ERR_SOCKET_TIMEOUT",
	"ETARGET",
	"ETIMEDOUT",
	"EUNSUPPORTEDPROTOCOL",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

const PNPM_ERROR_CODES = new Set([
	"ERR_PNPM_ADDING_TO_ROOT",
	"ERR_PNPM_BAD_PM_VERSION",
	"ERR_PNPM_EACCES",
	"ERR_PNPM_ENOENT",
	"ERR_PNPM_EPERM",
	"ERR_PNPM_FETCH_401",
	"ERR_PNPM_FETCH_403",
	"ERR_PNPM_FETCH_404",
	"ERR_PNPM_IGNORED_BUILDS",
	"ERR_PNPM_LOCKFILE_BREAKING_CHANGE",
	"ERR_PNPM_META_FETCH_FAIL",
	"ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND",
	"ERR_PNPM_NO_MATCHING_VERSION",
	"ERR_PNPM_NO_OFFLINE_META",
	"ERR_PNPM_NO_OFFLINE_TARBALL",
	"ERR_PNPM_OUTDATED_LOCKFILE",
	"ERR_PNPM_PEER_DEP_ISSUES",
	"ERR_PNPM_TARBALL_INTEGRITY",
	"ERR_PNPM_UNSUPPORTED_ENGINE",
	"ERR_PNPM_WORKSPACE_PKG_NOT_FOUND",
]);

const PACKAGE_MANAGER_ERROR_LINES = [
	{ pattern: /^npm (?:ERR!|error) code (\S+)$/gm, known: NPM_ERROR_CODES },
	{ pattern: /^\s*(ERR_PNPM_[A-Z0-9_]+)\b/gm, known: PNPM_ERROR_CODES },
];

/** The most specific failure code available, without any of the child's free-form output. */
export const installFailureDetail = (input: {
	spawnErrorCode?: string;
	exitCode: number | null;
	output: string;
}): string => {
	if (input.spawnErrorCode !== undefined) {
		return input.spawnErrorCode;
	}
	// npm keeps colors in a pipe with `color=always`.
	const output = stripVTControlCharacters(input.output);
	for (const { pattern, known } of PACKAGE_MANAGER_ERROR_LINES) {
		for (const match of output.matchAll(pattern)) {
			const code = match[1];
			if (code !== undefined && known.has(code)) {
				return code;
			}
		}
	}
	return input.exitCode === null ? "killed" : `exit code ${input.exitCode}`;
};

/**
 * {@link runCommand} that also says why the command failed. Each of stdout and stderr that is
 * not a terminal is piped, copied to ours as it arrives, and scanned for the package manager's
 * error code (pnpm prints its code on stdout). A terminal stream stays inherited, so prompts
 * and colors are unchanged.
 */
export const runCommandWithDetail = (
	cmd: string,
	args: string[],
	cwd: string,
	env?: NodeJS.ProcessEnv,
	/**
	 * `shell: false` for a native executable whose path may hold spaces, such as uv.
	 * `toStderr` keeps the child's output out of a stdout that holds JSON.
	 */
	options: { shell?: boolean; toStderr?: boolean } = {},
): Promise<CommandResult> =>
	new Promise((resolvePromise) => {
		const pipeUnlessTerminal = (stream: NodeJS.WriteStream) =>
			stream.isTTY === true ? "inherit" : "pipe";
		// npm/pnpm/yarn ship as .cmd shims on Windows, which need a shell to run.
		const child = spawn(cmd, args, {
			cwd,
			stdio: [
				"inherit",
				options.toStderr
					? process.stderr
					: pipeUnlessTerminal(process.stdout),
				pipeUnlessTerminal(process.stderr),
			],
			shell: options.shell ?? process.platform === "win32",
			env: commandEnv(env),
		});
		let output = "";
		// Pause the child while our pipe is full, as inherited stdio would block it.
		const forward = (
			source: NodeJS.ReadableStream,
			target: NodeJS.WriteStream,
		) => {
			source.on("data", (chunk: Buffer) => {
				output = (output + chunk.toString("utf8")).slice(
					-OUTPUT_TAIL_CHARS,
				);
				if (!target.write(chunk)) {
					source.pause();
					target.once("drain", () => source.resume());
				}
			});
		};
		if (child.stdout) forward(child.stdout, process.stdout);
		if (child.stderr) forward(child.stderr, process.stderr);
		// Callers may `process.exit` right after a failure, which drops writes still queued
		// for a pipe. An empty write's callback runs once everything before it is flushed.
		const flushed = (stream: NodeJS.WriteStream) =>
			new Promise<void>((resolveFlush) =>
				stream.write("", () => resolveFlush()),
			);
		let settled = false;
		const settle = (result: CommandResult) => {
			if (settled) return;
			settled = true;
			void Promise.all([
				flushed(process.stdout),
				flushed(process.stderr),
			]).then(() => resolvePromise(result));
		};
		child.on("error", (err) => {
			log.warning(
				"Could not run `%s %s`: %s",
				cmd,
				args.join(" "),
				err.message,
			);
			settle({
				ok: false,
				detail: installFailureDetail({
					// Prefixed so a missing package manager reads apart from npm's own
					// `npm error code ENOENT`.
					spawnErrorCode:
						"code" in err && typeof err.code === "string"
							? `spawn ${err.code}`
							: "spawn failed",
					exitCode: null,
					output,
				}),
			});
		});
		child.on("close", (code) => {
			if (code === 0) {
				settle({ ok: true });
				return;
			}
			log.warning(
				"`%s %s` exited with code %d.",
				cmd,
				args.join(" "),
				code,
			);
			settle({
				ok: false,
				detail: installFailureDetail({ exitCode: code, output }),
			});
		});
	});
