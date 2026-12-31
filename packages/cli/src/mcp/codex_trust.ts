import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseToml } from "@iarna/toml";
import { agents } from "add-mcp";

function isTable(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryRealpath(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function tryStat(path: string) {
	try {
		return statSync(path, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}

/** The main checkout of a worktree whose `.git` file reads `gitdir: <common>/worktrees/<name>`. */
function mainCheckout(dotGitFile: string): string | undefined {
	let contents: string;
	try {
		contents = readFileSync(dotGitFile, "utf8");
	} catch {
		return undefined;
	}
	const gitdir = /^gitdir:\s*(.+)$/m.exec(contents)?.[1]?.trim();
	if (!gitdir) {
		return undefined;
	}
	const worktrees = dirname(resolve(dirname(dotGitFile), gitdir));
	if (basename(worktrees) !== "worktrees") {
		return undefined;
	}
	const main = dirname(dirname(worktrees));
	return tryRealpath(main);
}

/**
 * Paths Codex checks for project trust, in Codex's precedence order: the folder itself, the
 * nearest enclosing git root, and for a worktree the main checkout. `suggested` is the git root
 * (covering every subfolder) or the folder itself outside git.
 */
function codexTrustCandidates(cwd: string): {
	candidates: string[];
	suggested: string;
} {
	const folder = tryRealpath(cwd) ?? resolve(cwd);
	for (let dir = folder; ; dir = dirname(dir)) {
		const dotGitPath = join(dir, ".git");
		const dotGit = tryStat(dotGitPath);
		if (dotGit) {
			const main = dotGit.isFile() ? mainCheckout(dotGitPath) : undefined;
			return {
				candidates: main ? [folder, dir, main] : [folder, dir],
				suggested: dir,
			};
		}
		if (dirname(dir) === dir) {
			return { candidates: [folder], suggested: folder };
		}
	}
}

/** Codex checks candidates in order and stops at the first entry with a trust_level; Windows keys fold case. */
export function codexTrustDecision(
	projects: unknown,
	candidates: string[],
	platform: NodeJS.Platform,
): { trusted: true } | { trusted: false; untrustedPath?: string } {
	if (!isTable(projects)) {
		return { trusted: false };
	}
	const fold = (path: string) =>
		platform === "win32" ? path.toLowerCase() : path;
	const byKey = new Map<string, Record<string, unknown>>();
	for (const [key, entry] of Object.entries(projects)) {
		if (isTable(entry)) {
			byKey.set(fold(key), entry);
		}
	}
	for (const candidate of candidates) {
		const level = byKey.get(fold(candidate))?.trust_level;
		if (level === "trusted") {
			return { trusted: true };
		}
		if (level === "untrusted") {
			return { trusted: false, untrustedPath: candidate };
		}
	}
	return { trusted: false };
}

type ReadCodexProjectsResult =
	| { status: "missing" }
	| { status: "unreadable" }
	| { status: "parsed"; projects: unknown };

function readCodexProjects(configPath: string): ReadCodexProjectsResult {
	let raw: string;
	try {
		raw = readFileSync(configPath, "utf8");
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "ENOENT"
		) {
			return { status: "missing" };
		}
		return { status: "unreadable" };
	}
	try {
		return { status: "parsed", projects: parseToml(raw).projects };
	} catch {
		return { status: "unreadable" };
	}
}

/**
 * Codex loads a project's `.codex/config.toml` only after the project is trusted in Codex's own
 * config. A missing config file counts as untrusted; an existing config file that cannot be read
 * or parsed skips the check so the hint cannot tell the user to add a duplicate `[projects]` table.
 */
export function codexTrustWarning(cwd: string): string | undefined {
	const configPath = agents.codex.configPath;
	const codexHome = tryRealpath(dirname(configPath));
	const projectCodexDir = tryRealpath(join(cwd, ".codex"));
	if (codexHome && projectCodexDir) {
		const fold = (path: string) =>
			process.platform === "win32" ? path.toLowerCase() : path;
		if (fold(codexHome) === fold(projectCodexDir)) {
			return undefined;
		}
	}
	const loaded = readCodexProjects(configPath);
	if (loaded.status === "unreadable") {
		return undefined;
	}
	const { candidates, suggested } = codexTrustCandidates(cwd);
	const decision = codexTrustDecision(
		loaded.status === "parsed" ? loaded.projects : undefined,
		candidates,
		process.platform,
	);
	if (decision.trusted) {
		return undefined;
	}
	if (decision.untrustedPath) {
		return `Codex ignores .codex/config.toml because ${decision.untrustedPath} is marked untrusted. Open Codex there and choose to trust the folder, or set trust_level = "trusted" for it in ${configPath}.`;
	}
	const tomlKey = suggested.includes("'")
		? JSON.stringify(suggested)
		: `'${suggested}'`;
	return `Codex ignores .codex/config.toml until you trust ${suggested}. Open Codex there and choose to trust the folder, or add [projects.${tomlKey}] with trust_level = "trusted" to ${configPath}.`;
}
