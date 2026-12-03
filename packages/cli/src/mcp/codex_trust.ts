import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parse as parseToml } from "@iarna/toml";
import { agents } from "add-mcp";

function isTable(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The paths Codex accepts as this folder's trust key: the canonical git root, plus the main
 * repository's root for a worktree, or the folder itself outside git. A trust entry on a parent
 * or a subdirectory does not count.
 */
function codexProjectRoots(cwd: string): [string, ...string[]] {
	let output: string;
	try {
		output = execFileSync(
			"git",
			[
				"-C",
				cwd,
				"rev-parse",
				"--path-format=absolute",
				"--show-toplevel",
				"--git-common-dir",
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		);
	} catch {
		return [realpathSync(cwd)];
	}
	const [toplevel = cwd, commonDir] = output.trim().split("\n");
	const root = realpathSync(toplevel);
	if (commonDir && basename(commonDir) === ".git") {
		const main = realpathSync(dirname(commonDir));
		if (main !== root) {
			return [root, main];
		}
	}
	return [root];
}

function codexTrustsAny(configPath: string, roots: string[]): boolean {
	let projects: unknown;
	try {
		projects = parseToml(readFileSync(configPath, "utf8")).projects;
	} catch {
		return false;
	}
	if (!isTable(projects)) {
		return false;
	}
	return roots.some((root) => {
		const entry = projects[root];
		return isTable(entry) && entry.trust_level === "trusted";
	});
}

/**
 * Codex loads a project's `.codex/config.toml` only after the project is trusted in Codex's own
 * config. A config file that is missing or cannot be parsed counts as untrusted.
 */
export function codexTrustWarning(cwd: string): string | undefined {
	const configPath = agents.codex.configPath;
	const roots = codexProjectRoots(cwd);
	if (codexTrustsAny(configPath, roots)) {
		return undefined;
	}
	return `Codex ignores .codex/config.toml until you trust ${roots[0]}. Open Codex there and choose to trust the folder, or add [projects.'${roots[0]}'] with trust_level = "trusted" to ${configPath}.`;
}
