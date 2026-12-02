import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";

/**
 * Resolved project + branch context for the `neon-env` CLI. The CLI owns this resolution
 * (flags, `.neon[/project.json]`, `NEON_*` env) so the `@neon/env` library functions can
 * stay filesystem- and env-agnostic.
 */
export interface ResolvedContext {
	projectId: string;
	/** Where {@link projectId} came from, so an API refusal can name `NEON_PROJECT_ID`. */
	projectSource: "flag" | "neon-file" | "env";
	/** Branch ref — a name (preferred for readability) or an id (`br-…`). */
	branch: string;
	/**
	 * Directory holding the `.neon` that was found, else `cwd`. The project's `neon.ts` and
	 * `.env.local` live here and nowhere else.
	 */
	projectDir: string;
}

export interface ResolveContextOptions {
	projectId?: string;
	branch?: string;
	cwd: string;
	env?: NodeJS.ProcessEnv;
}

/**
 * Resolve `projectId` and `branch` for a CLI invocation.
 *
 * The project is `--project-id`, then `.neon[/project.json]` walked up from `cwd`, then
 * `NEON_PROJECT_ID`: the `neon` CLI's order, so both CLIs pick the same project in a linked
 * directory. The branch is `--branch`, then `NEON_BRANCH` / `NEON_BRANCH_ID`, then `.neon`.
 *
 * Returns the resolved values, plus a `notice` when `.neon` overrode a `NEON_PROJECT_ID` that
 * names another project, or a list of human-readable reasons for any field that could not be
 * resolved (so the caller can render one combined error).
 */
export function resolveContext(
	options: ResolveContextOptions,
):
	| { ok: true; context: ResolvedContext; notice?: string }
	| { ok: false; missing: string[] } {
	const env = options.env ?? process.env;
	const found = findNeonFile(options.cwd);
	const file = found?.file;

	const flagProjectId = nonEmpty(options.projectId);
	const envProjectId = nonEmpty(env.NEON_PROJECT_ID);
	const project: ResolvedProject | undefined = flagProjectId
		? { id: flagProjectId, source: "flag" }
		: file?.projectId
			? { id: file.projectId, source: "neon-file" }
			: envProjectId
				? { id: envProjectId, source: "env" }
				: undefined;

	// A branch ref — name (preferred) or id. `NEON_BRANCH` carries the name; `NEON_BRANCH_ID`
	// is the legacy id-only var. The `.neon` file pins `branch` (name) via `neonctl link`,
	// with legacy `branchId` still honored. fetchEnv resolves either form by name or id.
	const branch =
		nonEmpty(options.branch) ??
		nonEmpty(env.NEON_BRANCH) ??
		nonEmpty(env.NEON_BRANCH_ID) ??
		file?.branch;

	const missing: string[] = [];
	if (!project) {
		missing.push(
			"project id — pass `--project-id`, add `projectId` to `.neon` (run `npx neon link`), or set `NEON_PROJECT_ID`.",
		);
	}
	if (!branch) {
		missing.push(
			"branch — pass `--branch`, set `NEON_BRANCH`/`NEON_BRANCH_ID`, or add `branch` to `.neon` (run `npx neon link` / `neon checkout <branch>`).",
		);
	}
	if (!project || !branch) return { ok: false, missing };

	const context: ResolvedContext = {
		projectId: project.id,
		projectSource: project.source,
		branch,
		projectDir: found?.dir ?? resolve(options.cwd),
	};
	if (
		found &&
		project.source === "neon-file" &&
		envProjectId &&
		envProjectId !== project.id
	) {
		return {
			ok: true,
			context,
			notice: `Using project ${project.id} from ${relative(resolve(options.cwd), found.path)}. NEON_PROJECT_ID names ${envProjectId}; pass --project-id ${envProjectId} to use that project.`,
		};
	}
	return { ok: true, context };
}

interface ResolvedProject {
	id: string;
	source: ResolvedContext["projectSource"];
}

interface NeonFile {
	projectId?: string;
	/** Branch ref — name (preferred) or id. Reads `branch`, falling back to legacy `branchId`. */
	branch?: string;
}

/**
 * Walk up from `cwd` looking for `.neon/project.json` (preferred) or `.neon` (neonctl
 * convention), with the same boundaries as the `neon` CLI's walk so both resolve the same
 * project directory: the home directory and the filesystem root are never checked, and
 * `.git` is not a boundary. Read-only.
 */
function findNeonFile(
	cwd: string,
): { file: NeonFile; dir: string; path: string } | null {
	const home = resolve(homedir());
	let current = resolve(cwd);

	while (current !== home) {
		const parent = dirname(current);
		if (parent === current) return null;
		for (const path of [
			resolve(current, ".neon", "project.json"),
			resolve(current, ".neon"),
		]) {
			const file = readNeonFileAt(path);
			if (file) return { file, dir: current, path };
		}
		current = parent;
	}
	return null;
}

function readNeonFileAt(path: string): NeonFile | null {
	if (!isFile(path)) return null;
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const obj = parsed as Record<string, unknown>;
	const out: NeonFile = {};
	if (typeof obj.projectId === "string" && obj.projectId !== "")
		out.projectId = obj.projectId;
	// Prefer the `branch` field (name or id, written by `neonctl link`); fall back to the
	// legacy id-only `branchId`.
	const branch =
		typeof obj.branch === "string" && obj.branch !== ""
			? obj.branch
			: typeof obj.branchId === "string" && obj.branchId !== ""
				? obj.branchId
				: undefined;
	if (branch) out.branch = branch;
	return out;
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function nonEmpty(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}
