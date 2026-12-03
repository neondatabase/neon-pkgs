import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseToml } from "@iarna/toml";
import { agents } from "add-mcp";

function isTable(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
	return existsSync(main) ? realpathSync(main) : undefined;
}

/**
 * The paths Codex accepts as this folder's trust key, in the order Codex checks them: the folder
 * itself, the nearest enclosing git root, and for a worktree the main checkout. Like Codex, this
 * finds the root by walking up to the nearest `.git` instead of running git. `suggested` is the
 * git root, which covers every folder in the checkout, or the folder itself outside git.
 */
function codexTrustCandidates(cwd: string): {
	candidates: string[];
	suggested: string;
} {
	const folder = realpathSync(cwd);
	for (let dir = folder; ; dir = dirname(dir)) {
		const dotGitPath = join(dir, ".git");
		const dotGit = statSync(dotGitPath, { throwIfNoEntry: false });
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

/** Codex lowercases Windows trust keys and compares them case-insensitively. */
export function codexTrusts(
	projects: unknown,
	candidates: string[],
	platform: NodeJS.Platform,
): boolean {
	if (!isTable(projects)) {
		return false;
	}
	const fold = (path: string) =>
		platform === "win32" ? path.toLowerCase() : path;
	const wanted = new Set(candidates.map(fold));
	return Object.entries(projects).some(
		([key, entry]) =>
			wanted.has(fold(key)) &&
			isTable(entry) &&
			entry.trust_level === "trusted",
	);
}

function readCodexProjects(configPath: string): unknown {
	try {
		return parseToml(readFileSync(configPath, "utf8")).projects;
	} catch {
		return undefined;
	}
}

/**
 * Codex loads a project's `.codex/config.toml` only after the project is trusted in Codex's own
 * config. A config file that is missing or cannot be parsed counts as untrusted.
 */
export function codexTrustWarning(
	cwd: string,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const configPath = agents.codex.configPath;
	const { candidates, suggested } = codexTrustCandidates(cwd);
	if (codexTrusts(readCodexProjects(configPath), candidates, platform)) {
		return undefined;
	}
	return `Codex ignores .codex/config.toml until you trust ${suggested}. Open Codex there and choose to trust the folder, or add [projects.'${suggested}'] with trust_level = "trusted" to ${configPath}.`;
}
