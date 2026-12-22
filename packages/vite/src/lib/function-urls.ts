import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type BranchTarget, resolveConfig } from "@neon/config";
import { functionBaseUrl } from "@neon/env";
import type { Project } from "./project.js";

/** The deployed URL of every Function on the linked branch, by slug. */
export async function deployedUrls(
	project: Project,
): Promise<Record<string, string>> {
	const variables =
		Object.keys(project.dotenv).length > 0 ? project.dotenv : process.env;
	const { NEON_BRANCH: name = "local", NEON_BRANCH_ID: id } = variables;
	const domains = (isDefault: boolean) => {
		const branch: BranchTarget = { name, id, exists: true, isDefault };
		const { preview } = resolveConfig(project.config, branch);
		return new Map(
			(preview?.functions ?? []).flatMap(({ slug, customDomains }) =>
				customDomains?.[0] ? [[slug, customDomains[0]] as const] : [],
			),
		);
	};

	// `neon.ts` applies custom domains by branch. Most projects have none, and then the build
	// needs neither the CLI nor a network connection to know the URLs.
	const onDefault = domains(true);
	const onOther = domains(false);
	const depends =
		JSON.stringify([...onDefault]) !== JSON.stringify([...onOther]);
	const custom =
		depends && (await isDefaultBranch(project, id)) ? onDefault : onOther;

	return Object.fromEntries(
		project.functions.map(({ slug }) => {
			const domain = custom.get(slug);
			return [
				slug,
				domain ? `https://${domain}` : functionBaseUrl(slug, variables),
			];
		}),
	);
}

async function isDefaultBranch(
	{ dir, link }: Project,
	branch: string | undefined,
): Promise<boolean> {
	if (branch === undefined) return false;
	const args = ["branches", "get", branch, "--output", "json"];
	if (link.projectId) args.push("--project-id", link.projectId);
	try {
		const { stdout } = await promisify(execFile)("neon", args, {
			cwd: dir,
			// npm installs the CLI as a script on Windows, which only a shell can start.
			shell: process.platform === "win32",
		});
		const result: unknown = JSON.parse(stdout);
		if (typeof result === "object" && result && "default" in result) {
			return result.default === true;
		}
		throw new Error(
			"`neon branches get` did not say if the branch is the default",
		);
	} catch (cause) {
		throw new Error(
			"neon.ts has a custom domain, and only the default branch uses it. Asking the Neon CLI about the linked branch failed. Install `neon` and sign in, or set NEON_API_KEY.",
			{ cause },
		);
	}
}
