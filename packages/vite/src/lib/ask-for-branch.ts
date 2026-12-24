import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
	BranchFact,
	FunctionUrlsOptions,
} from "@neon-internals/env-core/function-urls";
import type { BuildBranch } from "./build-branch.js";

/** Everything that `neon.ts` can read about the branch, from the Neon CLI. */
export async function askForBranch(
	{ dir }: { dir: string },
	{ id, projectId }: BuildBranch,
	facts: readonly BranchFact[],
): Promise<FunctionUrlsOptions["branch"]> {
	const args = ["branches", "get", id, "--output", "json"];
	if (projectId) args.push("--project-id", projectId);
	try {
		// They go through a shell on Windows.
		for (const value of [id, projectId ?? id]) {
			if (!/^[a-z0-9][a-z0-9-]*$/i.test(value)) {
				throw new Error(
					`${JSON.stringify(value)} is not an ID of Neon.`,
				);
			}
		}
		const { stdout } = await promisify(execFile)("neon", args, {
			cwd: dir,
			// npm installs the CLI as a script on Windows, which only a shell can start.
			shell: process.platform === "win32",
		});
		return readBranch(JSON.parse(stdout), id);
	} catch (cause) {
		const needs = facts.map((fact) => `branch.${fact}`).join(" and ");
		throw new Error(
			[
				`Which domains the Functions have on branch ${id} depends on ${needs} in neon.ts, and the build does not know that.${facts.includes("isDefault") ? " Without a `branch` function, `customDomains` belong to the default branch." : ""}`,
				"- Either choose the domains by name in neon.ts, and set NEON_BRANCH to the name of the branch:",
				'  branch: ({ name }) => name === "main" ? { functions: { api: { customDomains: ["api.example.com"] } } } : {}',
				"- Or let the build ask Neon. It needs the package `neon`, and a sign-in or NEON_API_KEY and NEON_PROJECT_ID.",
				`Asking failed: ${firstLine(cause)}`,
			].join("\n"),
			{ cause },
		);
	}
}

/** The CLI writes what went wrong to stderr. */
function firstLine(cause: unknown): string {
	const stderr: unknown =
		cause instanceof Error ? Reflect.get(cause, "stderr") : undefined;
	const text = stderr || (cause instanceof Error ? cause.message : cause);
	return String(text).trim().split("\n")[0] ?? "";
}

function readBranch(value: unknown, id: string): FunctionUrlsOptions["branch"] {
	const read = (key: string): unknown =>
		typeof value === "object" && value !== null
			? Reflect.get(value, key)
			: undefined;
	const [name, isDefault, isProtected] = ["name", "default", "protected"].map(
		read,
	);
	if (
		read("id") !== id ||
		typeof name !== "string" ||
		typeof isDefault !== "boolean" ||
		typeof isProtected !== "boolean"
	) {
		throw new Error(`\`neon branches get\` did not describe branch ${id}.`);
	}
	const parentId = read("parent_id");
	const expiresAt = read("expires_at");
	return {
		id,
		name,
		isDefault,
		isProtected,
		// Missing when the branch has none, as in a deploy.
		...(typeof parentId === "string" && { parentId }),
		...(typeof expiresAt === "string" && { expiresAt }),
	};
}
